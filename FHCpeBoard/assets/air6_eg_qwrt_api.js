/* Unified SoftBank Air6 EG (AirOS Pro /cgi-bin/air6-api) and QWRT 6.18
 * (/cgi-bin/air6-modem-api + /ubus) adapter for FHCpeBoard (iOS & Android). */
(function(root){
  'use strict';
  const NetworkMode=typeof module!=='undefined'?require('./network_mode.js'):root.NetworkMode;
  const Air6Local=typeof module!=='undefined'?require('./air6_api.js'):root.Air6Local;
  const ENDPOINTS={
    'air6-eg':{variant:'eg',api:'/cgi-bin/air6-api',label:'SoftBank Air6 EG · AirOS Pro',model:'Air6 EG'},
    'air6-qwrt':{variant:'qwrt',api:'/cgi-bin/air6-modem-api',label:'SoftBank Air6 QWRT · OpenWrt 6.18',model:'Air6 QWRT'}
  };
  const LED_GROUPS=['power','status','wifi','sim','lte','level'];
  const error=(message,code)=>Object.assign(Error(message),code?{code}:{});
  const list=v=>Array.isArray(v)?v:[];
  const number=v=>v===null||v===undefined||String(v).trim()===''?NaN:Number(v);
  const val=(...values)=>String(values.find(v=>v!==undefined&&v!==null&&v!==''&&v!=='-')??'--');
  const signal=(type,...values)=>{
    if(Air6Local?.signal)return Air6Local.signal(type,...values);
    for(const v of values){const n=number(v);if(Number.isFinite(n)&&(type==='sinr'?n>=-50&&n<=50:n<0&&n>=(type==='rsrp'?-180:type==='rssi'?-140:-50)))return String(n);}
    return '--';
  };
  const smsTime=value=>Air6Local?.smsTime?Air6Local.smsTime(value):String(value||'');
  const stripCidr=ip=>String(ip||'').trim().replace(/\/\d+$/,'');
  const parseCidr=ip=>{
    const m=String(ip||'').trim().match(/^([^/\s]+)(?:\/(\d+))?$/);
    return m?{address:m[1],mask:m[2]?Number(m[2]):(m[1].includes(':')?128:32)}:null;
  };
  const normBandNum=b=>{
    const m=String(b||'').trim().match(/^[NB]?(\d+)$/i);
    return m?String(Number(m[1])):'';
  };
  const joinBandNums=arr=>{
    const nums=[...new Set(list(arr).map(normBandNum).filter(Boolean))].sort((a,b)=>Number(a)-Number(b));
    return nums.join('/');
  };
  const bandCodeList=(text,prefix='N')=>{
    const vals=String(text||'').trim().replace(/[BN]/gi,'').split(/[\s,\/]+/).filter(Boolean);
    if(!vals.length||vals.some(v=>!/^\d+$/.test(v)||Number(v)<1||Number(v)>1024))throw error('请填写有效频段，例如 1/3/41/78');
    return [...new Set(vals.map(Number))].sort((a,b)=>a-b).map(n=>prefix+n);
  };
  const todayKey=()=>{
    const d=new Date();
    return ''+d.getFullYear()+String(d.getMonth()+1).padStart(2,'0')+String(d.getDate()).padStart(2,'0');
  };
  const formatMbps=kbps=>{
    const n=number(kbps);
    if(!Number.isFinite(n)||n<=0)return '--';
    const mbps=n/1000;
    return Number.isInteger(mbps)?String(mbps):mbps.toFixed(1).replace(/\.0$/,'');
  };
  function parseDottedIpv6(str){
    const parts=String(str||'').trim().split('.');
    if(parts.length!==16||parts.some(p=>!/^\d+$/.test(p)||Number(p)>255))return '';
    const groups=[];
    for(let i=0;i<16;i+=2)groups.push(((Number(parts[i])<<8)|Number(parts[i+1])).toString(16));
    return groups.join(':').replace(/(^|:)0(:0)+(:|$)/,'::');
  }
  function parseQosResponse(raw){
    const text=Array.isArray(raw)?raw.join('\n'):String(raw||'');
    const lines=text.split(/\r?\n/);
    for(const line of lines){
      const m=line.match(/\+(?:C5GQOSRDP|CGEQOSRDP):\s*(.+)$/i);
      if(!m)continue;
      const cols=m[1].split(',').map(s=>s.trim().replace(/^"|"$/g,''));
      const qciNum=number(cols[1]);
      const dlKbps=number(cols[6]);
      const ulKbps=number(cols[7]);
      if(Number.isFinite(qciNum)||Number.isFinite(dlKbps)||Number.isFinite(ulKbps)){
        return {
          qci:Number.isFinite(qciNum)&&qciNum>0?String(qciNum):'--',
          dlAmbrMbps:formatMbps(dlKbps),
          ulAmbrMbps:formatMbps(ulKbps)
        };
      }
    }
    return null;
  }
  function parseCgcontrdpResponse(raw){
    const text=Array.isArray(raw)?raw.join('\n'):String(raw||'');
    const dns=[];
    let apn='';
    for(const line of text.split(/\r?\n/)){
      const m=line.match(/\+CGCONTRDP:\s*(.+)$/i);
      if(!m)continue;
      const cols=[];let cur='',inQ=false;
      for(const ch of m[1]){
        if(ch==='"')inQ=!inQ;
        else if(ch===','&&!inQ){cols.push(cur.trim());cur='';}
        else cur+=ch;
      }
      cols.push(cur.trim());
      if(!apn&&cols[2])apn=cols[2];
      for(const idx of [5,6]){
        const rawIp=String(cols[idx]||'').trim();
        if(!rawIp)continue;
        const v6=parseDottedIpv6(rawIp);
        const ip=v6||(/^(\d{1,3}\.){3}\d{1,3}$/.test(rawIp)?rawIp:rawIp.includes(':')?rawIp:'');
        if(ip&&!dns.includes(ip))dns.push(ip);
      }
    }
    return {apn,dns};
  }
  function parseCsqRssi(raw){
    const text=Array.isArray(raw)?raw.join('\n'):String(raw||'');
    const m=text.match(/\+CSQ:\s*(\d+)/i);
    if(!m)return null;
    const csq=Number(m[1]);
    if(!Number.isFinite(csq)||csq<0||csq>31)return null;
    return -113+2*csq;
  }
  function parseDataCid(raw){
    const text=Array.isArray(raw)?raw.join('\n'):String(raw||'');
    const cids=[];
    for(const line of text.split(/\r?\n/)){
      const m=line.match(/\+CGDCONT:\s*(\d+)\s*,\s*"[^"]*"\s*,\s*"([^"]*)"/i);
      if(!m)continue;
      const cid=Number(m[1]),apn=String(m[2]||'').toLowerCase();
      if(cid>=1&&cid<=8&&apn!=='ims'&&apn!=='sos')cids.push(cid);
    }
    return cids.length?cids:[1,2];
  }
  function shortVersion(distro,variant){
    const raw=String(distro||'').trim();
    if(!raw)return variant==='eg'?'AirOS Pro':'QWRT';
    const egMatch=raw.match(/AirOS\s+Pro\s+[\w.\-]+/i);
    if(egMatch)return egMatch[0];
    const qwrtMatch=raw.match(/QWRT\s+[\w.\-]+(?:\s+Max)?/i);
    if(qwrtMatch)return qwrtMatch[0];
    return raw.replace(/\s*\([^)]*\)\s*/g,' ').trim()||raw;
  }
  function parseMode(modem,carriers){
    if(modem.registered===false||modem.simReady===false||modem.radioOn===false)return '未注册';
    const badge=String(modem.badge||'').trim();
    if(/5G-A/i.test(badge))return '5G-A';
    if(/5G/i.test(badge))return carriers.length>=2||(Number(modem.caTotalBwMhz)||0)>=100?'5G-A':'5G SA';
    if(/4G|LTE/i.test(badge))return carriers.length>=2?'4G+':'4G';
    if(/3G|WCDMA/i.test(badge))return '3G';
    if(badge&&badge!=='离线'&&badge!=='初始化')return badge;
    if(NetworkMode?.label)return NetworkMode.label(carriers.some(c=>c.rat==='nr')?'NR5G-SA':'LTE',carriers.map(c=>({rat:c.rat,dlMHz:c.dlBandwidth})));
    return '--';
  }
  function normalizeCells(scan,modem,carriers){
    const out=[];
    const rawCells=list(scan?.cells);
    if(rawCells.length){
      for(const c of rawCells){
        if(!c||typeof c!=='object')continue;
        const isLte=Number(c.act)===7||/^B\d+/i.test(String(c.band||''))||(/^4G|LTE/i.test(String(c.rat||'')));
        const rat=isLte?'lte':'nr';
        const arfcn=val(c.arfcn,c.earfcn,c.nr_arfcn);
        const pci=val(c.pci);
        const rawBand=String(c.band||'').trim();
        const band=rawBand?(rat==='nr'?rawBand.replace(/^n/i,'N'):rawBand.replace(/^b/i,'B')):'--';
        const carrierIndex=carriers.findIndex(v=>v.rat===rat&&v.pci===pci&&v.arfcn===arfcn);
        out.push({
          pci,
          earfcn:arfcn,
          rsrp:signal('rsrp',c.rsrp),
          rsrq:signal('rsrq',c.rsrq),
          sinr:signal('sinr',c.sinr),
          isServing:!!c.isServing,
          isCarrier:!!(c.isServing||c.isScc||carrierIndex>=0),
          carrierIndex,
          rat,
          band,
          bandSource:'reported'
        });
      }
      return out;
    }
    for(let i=0;i<carriers.length;i++){
      const c=carriers[i];
      out.push({
        pci:c.pci,
        earfcn:c.arfcn,
        rsrp:c.rsrp,
        rsrq:c.rsrq,
        sinr:c.sinr,
        isServing:i===0,
        isCarrier:true,
        carrierIndex:i,
        rat:c.rat,
        band:c.band,
        bandSource:'reported'
      });
    }
    return out;
  }
  function normalizeOtaEg(raw,fallbackVersion){
    if(!raw||typeof raw!=='object')return {supported:true,current_version:fallbackVersion||'--',latest_version:'尚未检查',phase:'idle'};
    const cur=raw.current||{},chk=raw.lastCheck||null;
    const currentVersion=String(cur.version||fallbackVersion||'未知');
    const latestVersion=String(chk?.latestVersion||(chk?.reachable?currentVersion:'尚未检查'));
    const hasUpdate=!!chk?.hasUpdate;
    const notes=Array.isArray(chk?.changelog)&&chk.changelog.length?chk.changelog.join('\n'):String(chk?.notice||chk?.title||raw.message||'暂无更新说明');
    return {
      supported:true,
      egDirectUpgrade:true,
      current_version:currentVersion,
      current_epoch:Number(cur.buildCode)||0,
      latest_version:latestVersion,
      version:latestVersion,
      latest_sha256:String(chk?.cipherSha256||''),
      sha256:String(chk?.cipherSha256||''),
      size:Number(chk?.packageSize)||0,
      phase:hasUpdate?'ready':'idle',
      notes,
      message:String(raw.message||chk?.notice||''),
      releases:hasUpdate?[{version:latestVersion,build_epoch:Number(chk?.latestBuildCode)||0,sha256:String(chk?.cipherSha256||'')}]:[]
    };
  }
  function normalizeTelemetry(telemetry,extras={}){
    const variant=extras.variant==='eg'?'eg':'qwrt';
    const meta=ENDPOINTS[variant==='eg'?'air6-eg':'air6-qwrt'];
    const modem=telemetry?.modem||{};
    const sys=telemetry?.system||{};
    const traffic=telemetry?.traffic||{};
    const clients=list(telemetry?.clients);
    const scan=extras.scan||null;
    const ants=list(scan?.antennas);
    const antRssi=ants.length?ants[0].rssi:extras.csqRssi??null;

    const rawCarriers=list(modem.carriers);
    const carriers=[];
    for(let i=0;i<rawCarriers.length;i++){
      const c=rawCarriers[i]||{};
      const isPcc=String(c.role||'').toUpperCase()==='PCC'||i===0;
      const isLte=/^B\d+/i.test(String(c.band||''))||(Number(c.arfcn)>0&&Number(c.arfcn)<100000);
      const rat=isLte?'lte':'nr';
      const bandRaw=String(c.band||'').trim();
      const band=bandRaw?(rat==='nr'?bandRaw.replace(/^n/i,'N'):bandRaw.replace(/^b/i,'B')):'--';
      const bw=number(c.bwMhz);
      const dlBw=Number.isFinite(bw)&&bw>0?bw+'MHz':'--';
      const ulConfigured=isPcc;
      const ulBw=ulConfigured?dlBw:'未配置';
      carriers.push({
        rat,
        dlBandwidth:dlBw,
        ulBandwidth:ulBw,
        ulConfigured,
        type:isPcc?'PCC':'SCC',
        band,
        pci:val(c.pci,isPcc?modem.pci:null),
        arfcn:val(c.arfcn,isPcc?modem.arfcn:null),
        bandwidth:'DL '+dlBw+' / UL '+ulBw,
        pucch:'--',
        pusch:'--',
        rsrp:signal('rsrp',c.rsrp,isPcc?modem.rsrp:null),
        rsrq:signal('rsrq',c.rsrq,isPcc?modem.rsrq:null),
        sinr:signal('sinr',c.sinr,isPcc?modem.sinr:null),
        rssi:signal('rssi',c.rssi,isPcc?antRssi:null)
      });
    }
    if(!carriers.length&&modem.registered&&modem.band&&modem.band!=='--'){
      const isLte=/^B\d+/i.test(String(modem.band))||(Number(modem.arfcn)>0&&Number(modem.arfcn)<100000);
      const rat=isLte?'lte':'nr';
      const band=String(modem.band).replace(/^[nb]/i,rat==='nr'?'N':'B');
      const bw=number(modem.bwMhz);
      const dlBw=Number.isFinite(bw)&&bw>0?bw+'MHz':'--';
      carriers.push({
        rat,dlBandwidth:dlBw,ulBandwidth:dlBw,ulConfigured:true,type:'PCC',band,
        pci:val(modem.pci),arfcn:val(modem.arfcn),bandwidth:'DL '+dlBw+' / UL '+dlBw,
        pucch:'--',pusch:'--',
        rsrp:signal('rsrp',modem.rsrp),rsrq:signal('rsrq',modem.rsrq),sinr:signal('sinr',modem.sinr),rssi:signal('rssi',antRssi)
      });
    }
    const totalBw=number(modem.caTotalBwMhz);
    const sumDl=carriers.reduce((acc,c)=>{const n=parseFloat(c.dlBandwidth);return acc+(Number.isFinite(n)?n:0);},0);
    const dlSummary=Number.isFinite(totalBw)&&totalBw>0?totalBw+'MHz':sumDl>0?sumDl+'MHz':'--';
    const ulSummary=carriers[0]?.ulBandwidth||'--';
    const caSummary=carriers.length?'DL '+dlSummary+' / UL '+ulSummary+' · '+carriers.length+'CC':'--';

    const allCells=normalizeCells(scan,modem,carriers);
    const metrics={
      rsrp:signal('rsrp',modem.rsrp,carriers[0]?.rsrp),
      rsrq:signal('rsrq',modem.rsrq,carriers[0]?.rsrq),
      sinr:signal('sinr',modem.sinr,carriers[0]?.sinr),
      rssi:signal('rssi',antRssi,carriers[0]?.rssi)
    };

    const cpuNum=number(sys.cpuPct);
    const ramNum=number(sys.ramPct);
    const temps=sys.temps||{};
    const tempVal=[temps.socC,temps.cpuC,temps.modemC,temps.wifiC].map(number).find(n=>Number.isFinite(n)&&n>-40&&n<150);

    const speedObj=extras.speed||{
      down:Number.isFinite(number(traffic.dlMbps??modem.dlMbps))?String(Math.max(0,number(traffic.dlMbps??modem.dlMbps))*125):null,
      up:Number.isFinite(number(traffic.ulMbps??modem.ulMbps))?String(Math.max(0,number(traffic.ulMbps??modem.ulMbps))*125):null
    };

    const totalRx=number(traffic.totalRxBytes??traffic.monthRxBytes??traffic.sessionRxBytes);
    const totalTx=number(traffic.totalTxBytes??traffic.monthTxBytes??traffic.sessionTxBytes);
    const fallbackRx=Number.isFinite(number(modem.rxGb))?Math.round(number(modem.rxGb)*1e9):undefined;
    const fallbackTx=Number.isFinite(number(modem.txGb))?Math.round(number(modem.txGb)*1e9):undefined;
    const air6Traffic={
      total_rx:Number.isFinite(totalRx)?totalRx:fallbackRx,
      total_tx:Number.isFinite(totalTx)?totalTx:fallbackTx
    };
    const todayRx=number(traffic.todayRxBytes),todayTx=number(traffic.todayTxBytes);
    const air6Daily=Number.isFinite(todayRx)&&Number.isFinite(todayTx)?[{date:todayKey(),rx:todayRx,tx:todayTx}]:[];

    const distro=String(sys.distro||extras.firmwareRelease||'');
    const swVersion=shortVersion(distro,variant);
    const wanIp=stripCidr(modem.wanIpv4)||'--';
    const wifiBands=telemetry?.wifi?.bands||{};
    const mloOn=!!telemetry?.wifi?.mloEnabled;
    const mloSsid=mloOn&&telemetry?.wifi?.mloSsid?String(telemetry.wifi.mloSsid):'';
    const ssid1=mloSsid||String(wifiBands.b5g?.ssid||wifiBands.b24g?.ssid||'--');
    const ssid2=String(wifiBands.b24g?.ssid||'--');
    const wifiSummary=mloSsid?mloSsid+' (MLO)':(wifiBands.b5g?.enabled&&wifiBands.b5g?.ssid?wifiBands.b5g.ssid:(wifiBands.b24g?.enabled&&wifiBands.b24g?.ssid?wifiBands.b24g.ssid:'--'));
    const onlineCount=telemetry?.clientCounts?.total??clients.length;
    const qos=extras.qos||{};
    const egLed=telemetry?.lan?.switchInfo?.ledEnabled??telemetry?.lan?.switch?.ledEnabled;
    const ledStatus=extras.ledStatus!==undefined?extras.ledStatus:(typeof egLed==='boolean'?(egLed?'1':'0'):undefined);

    return Object.assign({
      deviceOnline:true,
      air6Variant:variant,
      air6Capabilities:extras.capabilities||{},
      operator:val(modem.operatorShort,modem.operator),
      mode:parseMode(modem,carriers),
      deviceName:'SoftBank',
      deviceModel:meta.model,
      swVersion,
      air6FirmwareFull:val(distro,swVersion),
      hwVersion:val(sys.soc,'MediaTek T830 (MT6990)'),
      air6Kernel:val(sys.kernel),
      air6Baseband:val(extras.baseband),
      air6Module:'Quectel RG620T / MT6990',
      imei:val(modem.imei),
      imsi:val(modem.imsi),
      deviceSN:val(modem.iccid),
      deviceMac:val(extras.deviceMac),
      phoneNumber:'--',
      wanIp,
      ssid1,
      ssid2,
      wifiSummary,
      cpuUsage:Number.isFinite(cpuNum)&&cpuNum>=0&&cpuNum<=100?cpuNum.toFixed(1):'--',
      ramUsage:Number.isFinite(ramNum)&&ramNum>=0&&ramNum<=100?ramNum.toFixed(1):'--',
      air6Resources:{
        cpu:Number.isFinite(cpuNum)?cpuNum.toFixed(1):'--',
        ram:Number.isFinite(ramNum)?ramNum.toFixed(1):'--',
        total:Number.isFinite(number(sys.ramTotalMb))?number(sys.ramTotalMb)*1048576:undefined,
        temperature:Number.isFinite(tempVal)?tempVal:null
      },
      modemTemp:Number.isFinite(tempVal)?tempVal.toFixed(1)+'°':'',
      uptimeText:val(sys.uptimeStr),
      onlineNum:String(onlineCount),
      clientCount:String(onlineCount),
      clientDevices:[],
      carriers,
      allCells,
      bandTag:carriers.map(c=>c.band).join('+')||'--',
      caSummary,
      bandwidth:carriers[0]?.bandwidth||'--',
      pci:val(carriers[0]?.pci,modem.pci),
      pccArfcn:val(carriers[0]?.arfcn,modem.arfcn),
      downSpeed:speedObj.down,
      upSpeed:speedObj.up,
      dlAmbrMbps:val(qos.dlAmbrMbps),
      ulAmbrMbps:val(qos.ulAmbrMbps),
      qci:val(qos.qci),
      ledStatus,
      superMode:'0',
      updateTime:new Date().toLocaleString('zh-CN'),
      air6Traffic,
      air6Daily,
      air6Ota:extras.ota||{}
    },metrics);
  }
  const EG_DEFAULT_NR_BANDS=['N1','N3','N8','N28','N41','N77','N78','N79'];
  const EG_DEFAULT_LTE_BANDS=['B1','B3','B8','B28','B34','B39','B40','B41'];
  function buildControlsFromModem(modem,cells){
    const m=modem||{};
    const rawNrSupp=list(m.nrBandsHardware).length?list(m.nrBandsHardware):list(m.nrBandsSupported).length?list(m.nrBandsSupported):[...new Set([...EG_DEFAULT_NR_BANDS,...list(m.nrBandsLocked)])];
    const nrSupp=joinBandNums(rawNrSupp);
    const nrCur=joinBandNums(list(m.nrBandsLocked).length?m.nrBandsLocked:rawNrSupp);
    const lteSupp=joinBandNums(list(m.lteBandsSupported).length?m.lteBandsSupported:EG_DEFAULT_LTE_BANDS);
    const lteCur=lteSupp;
    const arfcn=number(m.cellLockArfcn);
    const hasPci=m.cellLockPci!==undefined&&m.cellLockPci!==null&&String(m.cellLockPci).trim()!=='';
    const pci=hasPci?number(m.cellLockPci):'';
    const isLteLock=Number.isFinite(arfcn)&&arfcn>0&&arfcn<100000;
    return {
      bands:{
        support_nr_band:nrSupp,
        current_nr_band:nrCur||nrSupp,
        support_lte_band:lteSupp,
        current_lte_band:lteCur,
        lte_readonly:true
      },
      rat:String(m.ratCode??'21'),
      single:{
        lock_mode:m.cellLocked?3:0,
        act:isLteLock?7:11,
        arfcn:Number.isFinite(arfcn)?arfcn:0,
        pci:hasPci&&Number.isFinite(pci)?pci:''
      },
      multiple:{lte_cell_count:0,nr_cell_count:0,lte_cell_list:[],nr_cell_list:[]},
      cells:list(cells)
    };
  }
  async function probeEndpoint(options,fhLine,timeoutMs=4000){
    const info=ENDPOINTS[fhLine];
    try{
      const r=await options.fetch(options.host+info.api+'?action=auth_status',{
        method:'GET',
        headers:{Accept:'application/json, text/plain, */*',Cookie:''},
        timeoutMs
      });
      if(!r)return options.reportTransportError?{transportError:'无法连接到设备，请检查设备地址与网络连接'}:null;
      if(r.status===0)return options.reportTransportError?{transportError:'无法连接到设备，请检查设备地址与网络连接'}:null;
      const txt=await r.text();
      let data;try{data=JSON.parse(txt);}catch(_){return null;}
      if(!data||typeof data!=='object'||typeof data.ok!=='boolean')return null;
      if(r.status===403&&data.ok===false&&data.error){
        return Object.assign({fhLine},info,{authStatus:{ok:false,blockedError:String(data.error)}});
      }
      if(r.status===401&&data.authRequired){
        return Object.assign({fhLine},info,{authStatus:{ok:true,passwordConfigured:true,authenticated:false}});
      }
      if(r.status===400&&data.ok===false&&typeof data.error==='string'&&/未知|action/i.test(data.error)){
        return Object.assign({fhLine},info,{authStatus:{ok:true,passwordConfigured:false,authenticated:true}});
      }
      if(r.status!==200)return null;
      if(!('authenticated' in data)&&!('passwordConfigured' in data))return null;
      return Object.assign({fhLine},info,{authStatus:data});
    }catch(e){
      if(options.reportTransportError)return {transportError:e?.message||'无法连接到设备，请检查设备地址与网络连接'};
      return null;
    }
  }
  async function detect(options){
    const timeoutMs=options.timeoutMs||4000;
    const tasks=[
      probeEndpoint(options,'air6-eg',timeoutMs),
      probeEndpoint(options,'air6-qwrt',timeoutMs)
    ];
    return new Promise(resolve=>{
      let remaining=tasks.length,done=false;
      const errors=[];
      for(const p of tasks){
        Promise.resolve(p).then(res=>{
          if(done)return;
          if(res&&res.fhLine){done=true;resolve(res);return;}
          if(res&&res.transportError)errors.push(res.transportError);
          if(--remaining===0&&!done){
            done=true;
            resolve(options.reportTransportError&&errors.length===tasks.length?{transportError:errors[0]}:null);
          }
        }).catch(()=>{
          if(!done&&--remaining===0){done=true;resolve(null);}
        });
      }
    });
  }
  function create(options){
    const initialLine=ENDPOINTS[options.fhLine]?options.fhLine:'air6-qwrt';
    let spec=ENDPOINTS[initialLine];
    let fhLine=initialLine;
    const base=options.host;
    let authenticated=false,sessionToken='',ubusSid='',savedUser='root',savedPassword='',reauthPromise=null,atQueue=Promise.resolve(),lastTelemetry=null,lastTelemetryAt=0,lastScan=null,lastScanAt=0;
    let initialDetected=options.initialDetected&&options.initialDetected.fhLine?options.initialDetected:null;
    let baseband='',basebandProbed=false,dataCids=null,dataCidsAt=0,qosInfo=null,qosAt=0,pdpInfo={apn:'',dns:[]},csqRssi=null,deviceMac='',ledState=undefined,ledPollInterval=15;
    let otaData=null,otaAt=0,firmwareInfo=null,lastWanCounter=null,smsSnapshot=null,smsSnapshotAt=0;
    let responseRequestId;
    const emit=(name,data)=>options.evalJS?options.evalJS('window.'+name+' && window.'+name+'('+JSON.stringify(responseRequestId&&data&&typeof data==='object'?Object.assign({},data,{requestId:responseRequestId}):data).replace(/</g,'\\u003c')+');'):Promise.resolve();
    const capabilities=()=>({
      variant:spec.variant,
      rat:true,
      band:true,
      lteBandEditable:false,
      cell:true,
      multiCell:false,
      wifi:spec.variant==='eg'||!!ubusSid,
      clients:true,
      wan:true,
      sms:true,
      at:true,
      cfun:true,
      usb:spec.variant==='qwrt'&&!!ubusSid,
      imei:true,
      imeiRestore:true,
      led:spec.variant==='eg'||!!ubusSid,
      netmaint:true,
      wifipower:spec.variant==='qwrt'&&!!ubusSid,
      ota:spec.variant==='eg',
      rf:false,
      smsconfig:false,
      scheduler:false,
      failover:false
    });

    function authHeaders(extra={}){
      const h=Object.assign({Accept:'application/json, text/plain, */*'},extra);
      const ck=[];
      if(sessionToken){
        h['Authorization']='Bearer '+sessionToken;
        h['X-Air6-Session']=sessionToken;
        ck.push('air6_sid='+sessionToken);
      }
      if(ubusSid){
        h['X-Ubus-Session']=ubusSid;
        ck.push('sysauth_http='+ubusSid,'sysauth='+ubusSid);
      }
      if(ck.length)h['Cookie']=ck.join('; ');
      return h;
    }
    async function reauth(){
      if(!authenticated)return false;
      if(reauthPromise)return reauthPromise;
      reauthPromise=(async()=>{
        try{
          if(spec.variant==='eg'){
            if(!savedPassword)return false;
            const r=await options.fetch(base+spec.api,{
              method:'POST',
              headers:{Accept:'application/json, text/plain, */*','Content-Type':'application/json; charset=UTF-8',Cookie:''},
              body:JSON.stringify({action:'auth_login',password:savedPassword}),
              timeoutMs:15000
            });
            const data=JSON.parse(await r.text());
            if(r.ok&&data&&data.ok!==false&&data.sessionToken){
              sessionToken=String(data.sessionToken);
              return true;
            }
            return false;
          }
          let newSid=await ubusLogin(savedUser||'root',savedPassword||'');
          if(!newSid&&savedUser&&savedUser!=='root'){
            newSid=await ubusLogin('root',savedPassword||'');
            if(newSid)savedUser='root';
          }
          if(newSid)ubusSid=newSid;
          if(savedPassword){
            try{
              const r=await options.fetch(base+spec.api,{
                method:'POST',
                headers:{Accept:'application/json, text/plain, */*','Content-Type':'application/json; charset=UTF-8',Cookie:''},
                body:JSON.stringify({action:'auth_login',password:savedPassword}),
                timeoutMs:12000
              });
              const data=JSON.parse(await r.text());
              if(r.ok&&data&&data.ok!==false){
                if(data.sessionToken)sessionToken=String(data.sessionToken);
                if(!ubusSid&&data.ubusSid)ubusSid=String(data.ubusSid);
              }
            }catch(_){}
          }
          return !!(ubusSid||sessionToken);
        }catch(_){return false;}
      })().finally(()=>{reauthPromise=null;});
      return reauthPromise;
    }
    async function apiGet(action,params={},timeoutMs=15000,_retried=false){
      if(options.isActive&&!options.isActive())throw error('旧设备会话已取消','STALE');
      const qs=Object.entries(Object.assign({action},params)).map(([k,v])=>encodeURIComponent(k)+'='+encodeURIComponent(v)).join('&');
      const r=await options.fetch(base+spec.api+'?'+qs,{method:'GET',headers:authHeaders(),timeoutMs});
      if(r.status===401||r.status===403){
        if(!_retried&&action!=='auth_status'&&authenticated&&await reauth())return apiGet(action,params,timeoutMs,true);
        authenticated=false;throw error('设备登录已失效，请重新登录','SESSION_EXPIRED');
      }
      if(!r.ok)throw error('Air6 接口失败（HTTP '+r.status+'）',r.status===0?'NETWORK':undefined);
      let data;try{data=JSON.parse(await r.text());}catch(_){throw error('Air6 返回了非 JSON 数据','PROTOCOL');}
      if(!data||typeof data!=='object')throw error('Air6 响应不完整','PROTOCOL');
      if(data.authRequired){
        if(!_retried&&action!=='auth_status'&&authenticated&&await reauth())return apiGet(action,params,timeoutMs,true);
        authenticated=false;throw error(data.error||'登录已失效，请重新登录','SESSION_EXPIRED');
      }
      if(data.ok===false)throw error(data.error||data.message||'Air6 接口返回错误');
      return data;
    }
    async function apiPost(payload,timeoutMs=45000,_retried=false){
      if(options.isActive&&!options.isActive())throw error('旧设备会话已取消','STALE');
      const hdrs=payload.action==='auth_login'
        ? {Accept:'application/json, text/plain, */*','Content-Type':'application/json; charset=UTF-8',Cookie:''}
        : authHeaders({'Content-Type':'application/json; charset=UTF-8'});
      const r=await options.fetch(base+spec.api,{
        method:'POST',
        headers:hdrs,
        body:JSON.stringify(payload),
        timeoutMs
      });
      const text=await r.text();
      let data=null;try{data=JSON.parse(text);}catch(_){}
      if(r.status===401||r.status===403||data?.authRequired){
        if(payload.action==='auth_login')throw error(data?.error||'管理员密码错误','AUTH_REJECTED');
        if(!_retried&&authenticated&&await reauth())return apiPost(payload,timeoutMs,true);
        authenticated=false;throw error(data?.error||'登录会话已过期，请重新登录','SESSION_EXPIRED');
      }
      if(!r.ok&&!data)throw error('Air6 请求失败（HTTP '+r.status+'）',r.status===0?'NETWORK':undefined);
      if(!data||typeof data!=='object')throw error('Air6 返回了非 JSON 数据','PROTOCOL');
      if(data.ok===false)throw error(data.error||data.message||'操作失败');
      return data;
    }
    function runAtSafe(cmd,timeoutMs=6000){
      const task=atQueue.then(async()=>{
        try{
          const res=await apiPost({action:'run_at',cmd},timeoutMs);
          return Array.isArray(res.output)?res.output.join('\n'):String(res.output??(Array.isArray(res.lines)?res.lines.join('\n'):''));
        }catch(e){
          if(e.code==='STALE'||e.code==='SESSION_EXPIRED')throw e;
          return '';
        }
      });
      atQueue=task.catch(()=>{});
      return task;
    }
    async function ubusCall(object,method,args={},timeoutMs=12000,_retried=false){
      if(!ubusSid){
        if(!_retried&&authenticated&&await reauth()&&ubusSid)return ubusCall(object,method,args,timeoutMs,true);
        throw error('未获取 OpenWrt ubus 会话');
      }
      if(options.isActive&&!options.isActive())throw error('旧设备会话已取消','STALE');
      const r=await options.fetch(base+'/ubus',{
        method:'POST',
        headers:{'Content-Type':'application/json',Accept:'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'call',params:[ubusSid,object,method,args]}),
        timeoutMs
      });
      if(r.status===401||r.status===403){
        ubusSid='';
        if(!_retried&&authenticated&&await reauth()&&ubusSid)return ubusCall(object,method,args,timeoutMs,true);
        throw error('OpenWrt 会话已失效','SESSION_EXPIRED');
      }
      if(!r.ok)throw error('OpenWrt ubus 失败（HTTP '+r.status+'）',r.status===0?'NETWORK':undefined);
      let data;try{data=JSON.parse(await r.text());}catch(_){throw error('OpenWrt ubus 返回非 JSON');}
      if(data?.result?.[0]===6){
        ubusSid='';
        if(!_retried&&authenticated&&await reauth()&&ubusSid)return ubusCall(object,method,args,timeoutMs,true);
        throw error('OpenWrt 会话已过期','SESSION_EXPIRED');
      }
      if(!Array.isArray(data?.result)||data.result[0]!==0)throw error('OpenWrt '+object+'.'+method+' 调用失败（'+String(data?.result?.[0]??'err')+'）');
      return data.result[1]||{};
    }
    async function ubusLogin(user,password){
      if(options.isActive&&!options.isActive())throw error('旧设备会话已取消','STALE');
      const r=await options.fetch(base+'/ubus',{
        method:'POST',
        headers:{'Content-Type':'application/json',Accept:'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'call',params:['00000000000000000000000000000000','session','login',{username:user||'root',password:password||''}]}),
        timeoutMs:8000
      });
      if(!r.ok)return '';
      let data;try{data=JSON.parse(await r.text());}catch(_){return '';}
      if(Array.isArray(data?.result)&&data.result[0]===0&&data.result[1]?.ubus_rpc_session)return String(data.result[1].ubus_rpc_session);
      return '';
    }
    function updateSpeedFromTelemetry(telemetry){
      const wan=telemetry?.traffic?.interfaces?.wan;
      const rx=number(wan?.rxBytes),tx=number(wan?.txBytes),now=Date.now();
      let down=null,up=null;
      if(Number.isFinite(rx)&&Number.isFinite(tx)){
        if(lastWanCounter&&now-lastWanCounter.at>=250&&now-lastWanCounter.at<=15000&&rx>=lastWanCounter.rx&&tx>=lastWanCounter.tx){
          const dt=(now-lastWanCounter.at)/1000;
          down=String((rx-lastWanCounter.rx)/dt/1000);
          up=String((tx-lastWanCounter.tx)/dt/1000);
        }
        lastWanCounter={rx,tx,at:now};
      }
      if(down===null||up===null){
        const dlM=number(telemetry?.traffic?.dlMbps??telemetry?.modem?.dlMbps);
        const ulM=number(telemetry?.traffic?.ulMbps??telemetry?.modem?.ulMbps);
        down=Number.isFinite(dlM)&&dlM>=0?String(dlM*125):null;
        up=Number.isFinite(ulM)&&ulM>=0?String(ulM*125):null;
      }
      return {down,up};
    }
    async function readTelemetry(force=false){
      if(!force&&lastTelemetry&&Date.now()-lastTelemetryAt<2500)return lastTelemetry;
      const data=await apiGet('telemetry',force?{force:'1'}:{});
      lastTelemetry=data;
      lastTelemetryAt=Date.now();
      return data;
    }
    async function readCellScan(fresh=false){
      if(!fresh&&lastScan&&Date.now()-lastScanAt<10000)return lastScan;
      try{
        const res=await apiGet('cell_scan',{mode:'fast'},15000);
        if(res?.scan){lastScan=res.scan;lastScanAt=Date.now();}
      }catch(e){if(e.code==='STALE'||e.code==='SESSION_EXPIRED')throw e;}
      return lastScan;
    }
    async function probeBasebandOnce(){
      if(basebandProbed&&baseband)return baseband;
      const raw=await runAtSafe('AT+CGMR',3500);
      const line=raw.split(/\r?\n/).map(s=>s.trim()).find(s=>s&&!/^(OK|ERROR|AT\+CGMR|\(无返回内容\))$/i.test(s))||'';
      const cleaned=line.replace(/^\+CGMR:\s*/i,'').trim();
      if(cleaned&&!/无返回|error/i.test(cleaned)){baseband=cleaned;basebandProbed=true;}
      return baseband;
    }
    async function probeQosAndExtras(fresh=false){
      if(!fresh&&qosInfo&&Date.now()-qosAt<60000)return qosInfo;
      const ubusTasks=Promise.all([
        spec.variant==='qwrt'&&ubusSid?ubusCall('luci.led','get',{},3000).catch(()=>null):Promise.resolve(null),
        spec.variant==='qwrt'&&ubusSid&&!deviceMac?ubusCall('luci.air6mlo','status',{},3000).catch(()=>null):Promise.resolve(null)
      ]);
      const atTask=(async()=>{
        if(!dataCids||Date.now()-dataCidsAt>300000){
          const cgd=await runAtSafe('AT+CGDCONT?',3000);
          dataCids=parseDataCid(cgd);
          dataCidsAt=Date.now();
        }
        const cid=dataCids[0]||1;
        const r5g=await runAtSafe('AT+C5GQOSRDP='+cid,3000);
        let found=parseQosResponse(r5g);
        if(!found){
          const r4g=await runAtSafe('AT+CGEQOSRDP='+cid,2500);
          found=parseQosResponse(r4g);
        }
        if(found){qosInfo=found;qosAt=Date.now();}
        else if(!qosInfo){qosInfo={qci:'--',dlAmbrMbps:'--',ulAmbrMbps:'--'};qosAt=Date.now()-45000;}
        const dp=await runAtSafe('AT+CGCONTRDP='+cid,3000);
        const parsedDp=parseCgcontrdpResponse(dp);
        if(parsedDp.dns.length||parsedDp.apn)pdpInfo=parsedDp;
        if(!lastScan?.antennas?.length){
          const csqRaw=await runAtSafe('AT+CSQ',2500);
          const rssiVal=parseCsqRssi(csqRaw);
          if(rssiVal!==null)csqRssi=rssiVal;
        }
      })();
      const [[led,mlo]]=await Promise.all([ubusTasks,atTask]);
      if(led?.flags&&typeof led.flags==='object'){
        ledState=Object.values(led.flags).some(v=>String(v)==='1')?'1':'0';
        if(Number(led.poll_interval)>=2&&Number(led.poll_interval)<=60)ledPollInterval=Number(led.poll_interval);
      }
      if(mlo){
        if(mlo.hostapd?.macaddr)deviceMac=String(mlo.hostapd.macaddr).toUpperCase();
        else if(mlo.observed?.address)deviceMac=String(mlo.observed.address).toUpperCase();
      }
      return qosInfo;
    }
    async function readOta(fresh=false){
      if(!fresh&&otaData&&Date.now()-otaAt<60000)return otaData;
      if(spec.variant==='qwrt'){
        let curVer=shortVersion(lastTelemetry?.system?.distro,'qwrt');
        if(ubusSid&&!firmwareInfo){
          try{firmwareInfo=await ubusCall('luci.air6firmware','status',{},6000);}catch(_){}
        }
        const m=String(firmwareInfo?.release||'').match(/DISTRIB_RELEASE='([^']+)'/);
        if(m)curVer='QWRT '+m[1];
        otaData={supported:false,current_version:curVer,latest_version:curVer,phase:'idle',message:'QWRT 固件请通过路由器 LuCI 系统页面升级',notes:String(firmwareInfo?.reason||'当前固件为 QWRT 定制版本，不支持在线热更新')};
        otaAt=Date.now();
        return otaData;
      }
      try{
        const raw=await apiGet('ota_status',{},10000);
        otaData=normalizeOtaEg(raw,shortVersion(lastTelemetry?.system?.distro,'eg'));
        otaAt=Date.now();
        return otaData;
      }catch(e){
        if(fresh||e.code==='STALE'||e.code==='SESSION_EXPIRED')throw e;
        return otaData||{supported:false,current_version:shortVersion(lastTelemetry?.system?.distro,'eg'),message:'在线升级服务未就绪'};
      }
    }
    function buildEgWifiNetworks(wifi){
      const w=wifi||{},bands=w.bands||{},out=[];
      const items=[
        ['b24g','2.4GHz',bands.b24g],
        ['b5g','5GHz',bands.b5g],
        ['b6g','6GHz',bands.b6g]
      ];
      for(const [key,label,b] of items){
        if(!b||typeof b!=='object')continue;
        out.push({
          section:key,
          band:label+(b.htmode?' · '+b.htmode:''),
          ssid:String(b.ssid||''),
          enabled:b.enabled!==false,
          hidden:false,
          supportsHidden:false,
          radioDisabled:false,
          encryption:String(b.encryption||'sae-mixed'),
          canSetPassword:!/^(none|owe)$/i.test(String(b.encryption||'sae-mixed'))
        });
      }
      if(w.mloEnabled!==undefined){
        out.unshift({
          section:'__eg_mlo__',
          band:'Wi-Fi 7 MLO 聚合',
          ssid:String(w.mloSsid||bands.b5g?.ssid||'Air6_MLO'),
          enabled:!!w.mloEnabled,
          hidden:false,
          supportsHidden:false,
          radioDisabled:false,
          encryption:'sae-mixed',
          canSetPassword:true,
          isMlo:true
        });
      }
      return out;
    }
    async function loadQwrtWifiNetworks(){
      if(ubusSid){
        const [uciRes,mloRes]=await Promise.all([
          ubusCall('uci','get',{config:'wireless'},8000),
          ubusCall('luci.air6mlo','status',{},8000).catch(()=>null)
        ]);
        const values=uciRes?.values||{};
        const out=[];
        if(mloRes&&mloRes.ok!==false){
          const mloSec=values.air6_mlo||{};
          const devs=list(mloRes.devices).length?list(mloRes.devices):list(mloSec.device);
          const linkBands=devs.map(d=>({radio0:'2.4G',radio1:'5G',radio2:'6G'}[d]||d)).join('+');
          out.push({
            section:'air6_mlo',
            band:'Wi-Fi 7 MLO'+(linkBands?' ('+linkBands+')':''),
            ssid:String(mloRes.ssid||mloSec.ssid||'MTK_MLO'),
            enabled:!!mloRes.enabled,
            hidden:!!mloRes.hidden,
            supportsHidden:true,
            radioDisabled:false,
            encryption:String(mloRes.encryption||mloSec.encryption||'sae'),
            canSetPassword:!/^(none|owe)$/i.test(String(mloRes.encryption||mloSec.encryption||'sae')),
            isMlo:true
          });
        }
        for(const [section,v] of Object.entries(values)){
          if(!v||v['.type']!=='wifi-iface'||v.mode!=='ap'||section==='air6_mlo'||v.mlo==='1')continue;
          const devName=Array.isArray(v.device)?v.device[0]:v.device;
          const radio=values[devName]||{};
          const bandLabel=({['2g']:'2.4GHz',['5g']:'5GHz',['6g']:'6GHz'}[String(radio.band||'').toLowerCase()])||String(radio.band||devName||'Wi-Fi');
          out.push({
            section,
            band:bandLabel+(radio.htmode?' · '+radio.htmode:''),
            ssid:String(v.ssid||''),
            enabled:String(v.disabled||'0')!=='1',
            hidden:String(v.hidden||'0')==='1',
            supportsHidden:true,
            radioDisabled:String(radio.disabled||'0')==='1',
            encryption:String(v.encryption||'none'),
            canSetPassword:/^(psk|sae)/i.test(String(v.encryption||''))
          });
        }
        return out;
      }
      const t=lastTelemetry||await readTelemetry();
      return buildEgWifiNetworks(t.wifi);
    }
    async function wifiAction(message){
      if(message.action==='air6WifiLoad'){
        try{
          const networks=spec.variant==='qwrt'?await loadQwrtWifiNetworks():buildEgWifiNetworks((await readTelemetry(true)).wifi);
          return await emit('air6WifiData',{ok:true,networks});
        }catch(e){await emit('air6WifiData',{ok:false,message:e.message});if(e.code)throw e;return;}
      }
      let submitted=false;
      try{
        const section=String(message.section||''),patch=message.patch||{};
        if(patch.ssid!==undefined){
          const ssid=String(patch.ssid);
          const len=unescape(encodeURIComponent(ssid)).length;
          if(len<1||len>32||/[\x00-\x1f\x7f]/.test(ssid))throw error('Wi-Fi 名称须为 1–32 字节且不能含控制字符');
        }
        if(patch.password&&!/^[\x20-\x7e]{8,63}$/.test(String(patch.password)))throw error('Wi-Fi 密码须为 8–63 位 ASCII 字符');
        if(spec.variant==='eg'){
          const payload={action:'save_wifi'};
          if(section==='__eg_mlo__'){
            payload.mloEnabled=patch.enabled!==false;
            if(patch.ssid!==undefined||patch.password){
              payload.bands={b5g:{}};
              if(patch.ssid!==undefined)payload.bands.b5g.ssid=String(patch.ssid);
              if(patch.password)payload.bands.b5g.key=String(patch.password);
            }
          }else if(['b24g','b5g','b6g'].includes(section)){
            const b={};
            if(patch.enabled!==undefined)b.enabled=!!patch.enabled;
            if(patch.ssid!==undefined)b.ssid=String(patch.ssid);
            if(patch.password)b.key=String(patch.password);
            payload.bands={[section]:b};
          }else throw error('未知无线频段：'+section);
          submitted=true;
          const res=await apiPost(payload,25000);
          let networks;try{networks=buildEgWifiNetworks((await readTelemetry(true)).wifi);}catch(_){}
          return await emit('air6WifiResult',{ok:true,section,networks,message:res.message||'Wi-Fi 设置已下发并重载生效'});
        }
        if(!ubusSid)throw error('QWRT 修改 Wi-Fi 需要 OpenWrt ubus 会话，请使用 root 账号登录');
        if(section==='air6_mlo'){
          const mlo=await ubusCall('luci.air6mlo','status',{},8000);
          submitted=true;
          if(patch.enabled===false){
            const dis=await ubusCall('luci.air6mlo','disable',{},15000);
            if(dis&&dis.ok===false)throw error(dis.error||'关闭 MLO 失败');
          }else{
            const devices=list(mlo.devices).length>=2?list(mlo.devices):['radio0','radio1'];
            const modes={};
            for(const r of list(mlo.radios))if(devices.includes(r.id)&&r.htmode)modes[r.id]=r.htmode;
            const cfgArgs={
              ssid:patch.ssid!==undefined?String(patch.ssid):String(mlo.ssid||'MTK_MLO'),
              encryption:String(mlo.encryption||'sae'),
              key:patch.password?String(patch.password):'',
              devices,
              modes,
              hidden:patch.hidden!==undefined?!!patch.hidden:!!mlo.hidden,
              exclusive:mlo.exclusive!==false
            };
            const res=await ubusCall('luci.air6mlo','configure',cfgArgs,20000);
            if(res&&res.ok===false)throw error(res.error||'保存 MLO 配置失败');
          }
          let networks;try{networks=await loadQwrtWifiNetworks();}catch(_){}
          return await emit('air6WifiResult',{ok:true,section,networks,message:'Air6 MLO 配置已保存并重载 Wi-Fi'});
        }
        const values=(await ubusCall('uci','get',{config:'wireless'},8000)).values||{};
        const before=values[section];
        if(!before||before['.type']!=='wifi-iface'||before.mode!=='ap')throw error('无线网络不存在，请刷新后重试');
        const change={};
        if(patch.ssid!==undefined)change.ssid=String(patch.ssid);
        if(patch.enabled!==undefined)change.disabled=patch.enabled?'0':'1';
        if(patch.hidden!==undefined)change.hidden=patch.hidden?'1':'0';
        if(patch.password)change.key=String(patch.password);
        if(!Object.keys(change).length)return await emit('air6WifiResult',{ok:true,section,networks:await loadQwrtWifiNetworks(),message:'设置未改变'});
        submitted=true;
        await ubusCall('uci','set',{config:'wireless',section,values:change},8000);
        await ubusCall('uci','apply',{rollback:false,timeout:30},20000);
        let networks;try{networks=await loadQwrtWifiNetworks();}catch(_){}
        return await emit('air6WifiResult',{ok:true,section,networks,message:'Wi-Fi 设置已应用并生效'});
      }catch(e){
        await emit('air6WifiResult',{ok:false,pending:submitted,message:submitted?'Wi-Fi 配置已提交，若手机短暂断线请重连后刷新确认':e.message});
        if(e.code)throw e;
      }
    }
    async function loadClients(){
      const t=await readTelemetry();
      const rows=[];
      const byMac=new Map();
      for(const c of list(t.clients)){
        const mac=String(c.mac||'').toLowerCase();
        const row={
          name:String(c.name||'未命名设备'),
          mac,
          ipv4:c.ip?[String(c.ip)]:[],
          ipv6:[],
          badge:String(c.badge||(c.isWireless?'Wi-Fi':'有线')),
          iface:String(c.iface||''),
          rssi:String(c.rssi||''),
          phyTxMbps:number(c.phyTxMbps)
        };
        if(mac)byMac.set(mac,row);
        rows.push(row);
      }
      if(spec.variant==='qwrt'&&ubusSid){
        try{
          const leases=await ubusCall('luci-rpc','getDHCPLeases',{},6000);
          const merged=Air6Local?.leaseDevices?Air6Local.leaseDevices(leases):[];
          for(const d of merged){
            const existing=d.mac?byMac.get(d.mac.toLowerCase()):null;
            if(existing){
              for(const ip4 of list(d.ipv4))if(!existing.ipv4.includes(ip4))existing.ipv4.push(ip4);
              for(const ip6 of list(d.ipv6))if(!existing.ipv6.includes(ip6))existing.ipv6.push(ip6);
            }else rows.push(d);
          }
        }catch(_){}
      }
      return rows;
    }
    async function loadWanInfo(){
      const items=[];
      if(spec.variant==='qwrt'&&ubusSid){
        try{
          const dump=await ubusCall('network.interface','dump',{},6000);
          for(const iface of list(dump.interface)){
            if(/^(wan|wan6|wwan|modem)/i.test(String(iface.interface||'')))items.push(iface);
          }
        }catch(_){}
      }
      const m=(lastTelemetry||await readTelemetry()).modem||{};
      const v4=parseCidr(m.wanIpv4),v6=parseCidr(m.wanIpv6);
      const liveDns=list(pdpInfo?.dns);
      const liveApn=pdpInfo?.apn||m.apn||'';
      const hasIp=items.some(i=>list(i['ipv4-address']).length||list(i['ipv6-address']).length);
      if(!items.length||!hasIp){
        items.unshift({
          interface:String(m.wanIface||'ccmni'),
          up:!!(m.registered&&(v4||v6)),
          proto:String(m.pdpType||'IPV4V6')+(liveApn?' · APN '+liveApn:''),
          'ipv4-address':v4?[v4]:[],
          'ipv6-address':v6?[v6]:[],
          'dns-server':liveDns
        });
      }else if(liveDns.length){
        for(const item of items){
          if(!list(item['dns-server']).length)item['dns-server']=liveDns;
        }
      }
      return items;
    }
    async function readCfun(){
      const m=(lastTelemetry||await readTelemetry()).modem||{};
      let mode=m.radioOn?'1':'0';
      const text=await runAtSafe('AT+CFUN?',6000);
      const match=text.match(/\+CFUN:\s*([014])/);
      if(match)mode=match[1];
      return {mode};
    }
    async function readUsb(){
      if(spec.variant!=='qwrt'||!ubusSid)return {supported:false};
      try{
        const st=await ubusCall('luci.usbmode','status',{},6000);
        const mapMode=v=>String(v||'').toLowerCase()==='host'?'rc':'ep';
        return {
          supported:st.supported!==false,
          mode:mapMode(st.mode),
          current_mode:mapMode(st.role||st.mode),
          reboot_required:false,
          raw:st
        };
      }catch(_){return {supported:false};}
    }
    async function toggleLedAction(message){
      const wantOn=String(message.switch)==='1';
      try{
        if(spec.variant==='qwrt'){
          if(!ubusSid)throw error('QWRT 控制指示灯需要 OpenWrt ubus 会话');
          for(const group of LED_GROUPS){
            await ubusCall('luci.led','set',{group,enabled:wantOn?'1':'0',poll_interval:String(ledPollInterval)},8000);
          }
          ledState=wantOn?'1':'0';
          await emit('updateData',{ledStatus:ledState});
          await emit('showUpdateToast',wantOn?'指示灯已开启':'指示灯已关闭');
          return;
        }
        const res=await apiPost({action:'save_lan',subAction:'set_lan_led',ledEnabled:wantOn},15000);
        ledState=wantOn?'1':'0';
        await emit('updateData',{ledStatus:ledState});
        await emit('showUpdateToast',res.message||(wantOn?'指示灯已开启':'指示灯已关闭'));
      }catch(e){
        await emit('updateData',{ledStatus:ledState??(wantOn?'0':'1'),_ctrlRevert:true});
        await emit('showUpdateToast','指示灯切换失败：'+e.message);
        if(e.code)throw e;
      }
    }
    async function netMaintAction(message){
      const op=String(message.op||'read');
      try{
        if(op==='read'){
          const t=await readTelemetry(true);
          const m=t.modem||{};
          let wifiPower=null;
          if(spec.variant==='qwrt'&&ubusSid){
            try{wifiPower=await ubusCall('luci.air6wifipower','status',{},6000);}catch(_){}
          }
          return await emit('air6NetMaintData',{
            ok:true,
            data:{
              apn:pdpInfo?.apn||m.apn||'',
              pdpType:m.pdpType||'IPV4V6',
              dataRoaming:!!m.dataRoaming,
              imsOn:!!m.imsOn,
              imsReg:!!m.imsReg,
              wifiPowerLevel:wifiPower?.level??null,
              supportsWifiPower:spec.variant==='qwrt'&&!!ubusSid&&!!wifiPower
            }
          });
        }
        if(op==='prefer_100m'){
          const res=await apiPost({action:'optimize_cellular',preset:'prefer_100m'},45000);
          qosAt=0;lastTelemetryAt=0;
          try{await readTelemetry(true);}catch(_){}
          return await emit('air6NetMaintData',{ok:true,op,message:res.message||'已优选 100MHz 5G-A 主载波（Mode 2 聚合兼容）'});
        }
        if(op==='auto_max_ca'){
          const res=await apiPost({action:'optimize_cellular',preset:'auto_max_ca'},35000);
          qosAt=0;lastTelemetryAt=0;
          try{await readTelemetry(true);}catch(_){}
          return await emit('air6NetMaintData',{ok:true,op,message:res.message||'已恢复全自动多载波驻网'});
        }
        if(op==='restart_wan'){
          const res=await apiPost({action:'system_action',subAction:'restart_wan'},35000);
          qosAt=0;lastTelemetryAt=0;
          return await emit('air6NetMaintData',{ok:true,op,message:res.message||'WAN 蜂窝重拨成功'});
        }
        if(op==='reboot_modem'){
          const res=await apiPost({action:'system_action',subAction:'reboot_modem'},45000);
          qosAt=0;lastTelemetryAt=0;
          return await emit('air6NetMaintData',{ok:true,op,message:res.message||'5G 基带软重启成功'});
        }
        if(op==='roaming'){
          const res=await apiPost({action:'set_mobile',subAction:'roaming',dataRoaming:!!message.dataRoaming},20000);
          lastTelemetryAt=0;
          return await emit('air6NetMaintData',{ok:true,op,data:{dataRoaming:!!message.dataRoaming},message:res.message||'数据漫游设置已更新'});
        }
        if(op==='apn'){
          const apn=String(message.apn||'').trim();
          const pdpType=String(message.pdpType||'IPV4V6').trim()||'IPV4V6';
          const auto=message.auto===true||!apn||/^auto$/i.test(apn);
          const res=await apiPost({action:'set_mobile',subAction:'apn',apn:auto?'':apn,pdpType,auto},25000);
          qosAt=0;lastTelemetryAt=0;
          return await emit('air6NetMaintData',{ok:true,op,message:res.message||'APN 设置已更新'});
        }
        if(op==='wifipower'){
          if(spec.variant!=='qwrt'||!ubusSid)throw error('仅 QWRT 支持无线功率档位切换');
          const level=Number(message.level);
          if(![1,2,3].includes(level))throw error('无线功率档位无效（1=低, 2=中, 3=高）');
          const res=await ubusCall('luci.air6wifipower','set',{level},15000);
          if(res&&res.ok===false)throw error(res.error||'功率档位设置失败');
          return await emit('air6NetMaintData',{ok:true,op,data:{wifiPowerLevel:level},message:'Wi-Fi 发射功率已切换为 '+({1:'低',2:'中',3:'高'}[level])+' 档'});
        }
        throw error('未知网络维护操作');
      }catch(e){
        await emit('air6NetMaintData',{ok:false,op,message:e.message});
        if(e.code)throw e;
      }
    }
    async function advanced(message){
      const kind=String(message.kind||'');
      let submitted=false;
      try{
        if(message.action==='air6AdvancedRead'){
          if(kind==='cfun')return await emit('air6AdvancedData',{ok:true,kind,data:await readCfun()});
          if(kind==='usb')return await emit('air6AdvancedData',{ok:true,kind,data:await readUsb()});
          if(kind==='imei'){const m=(await readTelemetry()).modem||{};return await emit('air6AdvancedData',{ok:true,kind,data:{imei:String(m.imei||''),origImei:String(m.origImei||'')}});}
          throw error('当前固件不支持该高级项');
        }
        const value=String(message.value??'').trim();
        if(kind==='cfun'){
          if(!['0','1','4'].includes(value))throw error('请选择全功能、飞行模式或关闭射频');
          submitted=true;
          const res=await apiPost({action:'set_mobile',subAction:'radio',radioOn:value==='1'},25000);
          const after=await readCfun();
          return await emit('air6AdvancedData',{ok:true,kind,data:after,message:res.message||'射频模式已更新'});
        }
        if(kind==='usb'){
          if(spec.variant!=='qwrt'||!ubusSid)throw error('当前固件不支持 USB 模式切换');
          if(!['rc','ep'].includes(value))throw error('请选择 RC 或 EP');
          submitted=true;
          const res=await ubusCall('luci.usbmode','set_mode',{mode:value==='rc'?'host':'device',network:'ecm'},15000);
          if(res&&res.ok===false)throw error(res.error||'USB 模式切换失败');
          const after=await readUsb();
          return await emit('air6AdvancedData',{ok:true,kind,data:after,message:'USB 模式已切换为 '+(value==='rc'?'RC 主机':'EP 设备')});
        }
        if(kind==='imei'){
          if(message.restore===true){
            submitted=true;
            const res=await apiPost({action:'set_mobile',subAction:'imei',mode:'restore'},30000);
            const m=(await readTelemetry(true)).modem||{};
            return await emit('air6AdvancedData',{ok:true,kind,data:{imei:String(res.imei||m.imei||''),origImei:String(res.origImei||m.origImei||'')},message:res.message||'已恢复出厂原装 IMEI'});
          }
          if(!/^\d{14,15}$/.test(value))throw error('IMEI 必须为 14 或 15 位数字');
          submitted=true;
          const res=await apiPost({action:'set_mobile',subAction:'imei',mode:'set',imei:value},30000);
          const m=(await readTelemetry(true)).modem||{};
          return await emit('air6AdvancedData',{ok:true,kind,data:{imei:String(res.imei||m.imei||value),origImei:String(res.origImei||m.origImei||'')},message:res.message||'IMEI 写入成功'});
        }
        throw error('当前固件不支持该高级项');
      }catch(e){
        await emit('air6AdvancedData',{ok:false,kind,pending:submitted,message:submitted?'命令已提交但结果未确认，请刷新核对':e.message});
        if(e.code)throw e;
      }
    }
    async function controls(section){
      const t=await readTelemetry(section==='rat'||section==='band');
      const scan=section==='cell'||!section?await readCellScan(true):lastScan;
      const norm=normalizeTelemetry(t,{variant:spec.variant,scan,csqRssi,qos:qosInfo,ledStatus:ledState,deviceMac,capabilities:capabilities(),baseband,ota:otaData||{}});
      const ctrl=buildControlsFromModem(t.modem,norm.allCells);
      if(section==='rat')return await emit('air6ControlData',{section,rat:ctrl.rat});
      if(section==='band')return await emit('air6ControlData',{section,bands:ctrl.bands,rat:ctrl.rat});
      await emit('air6ControlData',ctrl);
      return ctrl;
    }
    async function controlSummary(silent=false){
      if(!silent)await emit('air6ControlSummary',{loading:true});
      const t=lastTelemetry||await readTelemetry();
      const ctrl=buildControlsFromModem(t.modem,[]);
      const usb=await readUsb();
      const data={
        errors:{},
        bands:ctrl.bands,
        rat:ctrl.rat,
        single:ctrl.single,
        multiple:ctrl.multiple,
        cfun:{mode:t.modem?.radioOn?'1':'0'},
        usb,
        imei:{imei:String(t.modem?.imei||''),origImei:String(t.modem?.origImei||'')}
      };
      await emit('air6ControlSummary',data);
      return data;
    }
    async function writeControl(message){
      let res;
      if(message.action==='air6SetRat'){
        if(!['1','3','15','19','21'].includes(String(message.rat)))throw error('不支持的网络模式');
        res=await apiPost({action:'set_mobile',subAction:'rat',ratCode:Number(message.rat)},25000);
      }else if(message.action==='air6SetBands'){
        if(message.reset){
          res=await apiPost({action:'set_bandlock',reset:true},60000);
        }else{
          const nrRaw=String(message.nr||'').trim();
          if(!nrRaw)throw error('Air6 EG / QWRT 频段锁定请选择至少一个 5G NR 频段');
          const bands=bandCodeList(nrRaw,'N');
          res=await apiPost({action:'set_bandlock',bands},60000);
        }
      }else if(message.action==='air6SetCell'){
        const nr=message.rat==='nr';
        const arfcn=Number(message.arfcn);
        const hasPci=String(message.pci??'').trim()!=='';
        const pci=hasPci?Number(message.pci):null;
        if(!['nr','lte'].includes(message.rat)||!Number.isInteger(arfcn)||arfcn<1||(hasPci&&(!Number.isInteger(pci)||pci<0||pci>(nr?1007:503))))throw error('请填写有效的频点和 PCI（PCI 可留空以仅锁频点）');
        const payload={action:'set_celllock',arfcn,act:nr?11:7,lockType:2,persist:true};
        if(hasPci)payload.pci=pci;
        res=await apiPost(payload,45000);
      }else if(message.action==='air6SetCells'){
        throw error('Air6 EG / QWRT 使用单小区聚合兼容锁，请直接使用上方单小区锁定');
      }else if(message.action==='air6UnlockCell'){
        res=await apiPost({action:'set_celllock',unlock:true},30000);
      }else throw error('Air6 暂不支持此操作');
      qosAt=0;
      try{await readTelemetry(true);}catch(_){}
      await emit('air6WriteResult',{ok:true,message:res?.message||'设置已生效'});
    }
    async function sms(message){
      const type={smsSend:'send',smsDelete:'delete',smsRead:'read'}[message.action];
      const readStates={};
      try{
        if(message.action==='smsSend'){
          const phone=String(message.receiver||'').trim(),text=String(message.msg||'');
          if(!/^\+?[0-9]{3,20}$/.test(phone)||!text||text.length>1000)throw error('短信号码或内容无效');
          smsSnapshot=null;
          const res=await apiPost({action:'sms_action',subAction:'send',phone,text},30000);
          return await emit('air6SmsResult',{type:'send',ok:true,message:res.message||'短信已发送'});
        }
        const useSnap=['smsList','smsGet'].includes(message.action)&&smsSnapshot&&Date.now()-smsSnapshotAt<2000;
        const data=useSnap?smsSnapshot:await apiGet('sms_list',{},15000);
        if(!useSnap){smsSnapshot=data;smsSnapshotAt=Date.now();}
        const items=list(data.messages),recv=[],send=[],idMap=new Map();
        for(const m of items){
          if(!m||typeof m!=='object')continue;
          const outgoing=/^(sent|out|submitted)$/i.test(String(m.type||''));
          const rawId=String(m.id??'');
          if(!rawId)continue;
          const idx=(outgoing?'s':'r')+rawId;
          const ts=smsTime(m.timestamp||m.timeStr||'');
          idMap.set(idx,Number(rawId));
          if(outgoing){
            send.push({Index:idx,Receiver:String(m.phone||''),Sendtime:ts,Msg:String(m.text||'')});
          }else{
            const opened=m.read?'1':'0';
            readStates[idx]=opened;
            recv.push({Index:idx,Sender:String(m.phone||''),Recvtime:ts,Msg:String(m.text||''),Isopened:opened});
          }
        }
        if(type){
          const selected=[...(message.recv||[]),...(type==='delete'?message.send||[]:[])].map(v=>String(v?.Index??v));
          const ids=[...new Set(selected.map(k=>idMap.get(k)).filter(n=>Number.isFinite(n)))];
          if(!ids.length)throw error('短信列表已变化，请刷新后重试');
          smsSnapshot=null;
          for(const id of ids){
            await apiPost({action:'sms_action',subAction:type==='delete'?'delete':'mark_read',id},15000);
          }
          if(type==='read')for(const k of selected)readStates[k]='1';
          return await emit('air6SmsResult',{type,ok:true,recv:message.recv||[],readStates,message:type==='delete'?'短信已删除':'已标记为已读'});
        }
        if(message.action==='smsBadgeProbe'){
          return await emit('smsUpdate',{type:'badge',count:recv.filter(m=>m.Isopened==='0').length});
        }
        if(message.action==='smsList'){
          return await emit('smsUpdate',{
            type:'list',
            recv_index_list:recv.map(({Index,Isopened})=>({Index,Isopened})),
            send_index_list:send.map(({Index})=>({Index}))
          });
        }
        const pick=(arr,keys)=>arr.filter(m=>list(keys).some(k=>String(k?.Index??k)===m.Index));
        return await emit('smsUpdate',{type:'get',recv_msg_list:pick(recv,message.recv),send_msg_list:pick(send,message.send)});
      }catch(e){
        if(type)await emit('air6SmsResult',{type,ok:false,recv:message.recv||[],readStates,message:e.message});
        else await emit('smsUpdate',{type:message.action==='smsGet'?'get':'list',error:e.message});
        if(e.code)throw e;
      }
    }
    async function otaAction(message){
      const kind=String(message.kind||'status');
      try{
        if(spec.variant==='qwrt'){
          const data=await readOta(kind!=='status');
          return await emit('air6OtaData',{ok:true,kind,data});
        }
        let data;
        if(kind==='status')data=await readOta(message.fresh!==false);
        else if(kind==='check'){
          const raw=await apiPost({action:'ota_action',subAction:'check'},30000);
          otaData=normalizeOtaEg(raw,shortVersion(lastTelemetry?.system?.distro,'eg'));
          otaAt=Date.now();
          data=otaData;
        }else if(kind==='upgrade'||kind==='download'){
          const raw=await apiPost({action:'ota_action',subAction:'upgrade'},90000);
          otaData=normalizeOtaEg(raw,shortVersion(lastTelemetry?.system?.distro,'eg'));
          data=otaData;
        }else{
          data=await readOta(true);
        }
        return await emit('air6OtaData',{ok:true,kind,data});
      }catch(e){
        await emit('air6OtaData',{ok:false,kind,message:e.message});
        if(e.code)throw e;
      }
    }
    async function globalViews(){
      const views={};
      try{views.wifi={ok:true,networks:spec.variant==='qwrt'?await loadQwrtWifiNetworks():buildEgWifiNetworks(lastTelemetry?.wifi)};}catch(e){views.wifi={ok:false,message:e.message};}
      try{views.clients={ok:true,rows:await loadClients()};}catch(e){views.clients={ok:false,message:e.message};}
      try{views.wan={ok:true,items:await loadWanInfo()};}catch(e){views.wan={ok:false,message:e.message};}
      await emit('air6GlobalSnapshot',views);
    }

    return {
      async connect(user,password){
        authenticated=false;sessionToken='';ubusSid='';reauthPromise=null;savedUser=String(user||'root').trim()||'root';savedPassword=String(password??'');
        lastTelemetry=null;lastTelemetryAt=0;lastScan=null;lastScanAt=0;
        baseband='';basebandProbed=false;dataCids=null;dataCidsAt=0;qosInfo=null;qosAt=0;pdpInfo={apn:'',dns:[]};csqRssi=null;deviceMac='';ledState=undefined;
        otaData=null;otaAt=0;firmwareInfo=null;lastWanCounter=null;smsSnapshot=null;
        const detected=initialDetected||await probeEndpoint(options,fhLine,4000)||await detect(Object.assign({},options,{timeoutMs:4000}));
        initialDetected=null;
        if(!detected||!detected.fhLine)throw error(detected?.transportError||'未检测到 Air6 EG / QWRT 接口',detected?.transportError?'NETWORK':'PROTOCOL');
        fhLine=detected.fhLine;
        spec=ENDPOINTS[fhLine];
        const auth=detected.authStatus||{};
        if(auth.blockedError)throw error(auth.blockedError,'AUTH_REJECTED');
        const needAuth=!!auth.passwordConfigured||auth.authenticated===false;
        if(spec.variant==='eg'){
          if(needAuth){
            if(!savedPassword)throw error('该 Air6 EG 设备已设置管理员密码，请输入密码','AUTH_REJECTED');
            const loginRes=await apiPost({action:'auth_login',password:savedPassword},10000);
            if(loginRes.sessionToken)sessionToken=String(loginRes.sessionToken);
          }
        }else{
          const ubusTask=(async()=>{
            let sid=await ubusLogin(savedUser,savedPassword);
            if(!sid&&savedUser!=='root'){
              const rootSid=await ubusLogin('root',savedPassword);
              if(rootSid){sid=rootSid;savedUser='root';}
            }
            return sid;
          })();
          const apiLoginTask=savedPassword
            ? apiPost({action:'auth_login',password:savedPassword},10000).then(res=>({ok:true,res})).catch(err=>({ok:false,err}))
            : Promise.resolve(null);
          const [sid,apiLogin]=await Promise.all([ubusTask,apiLoginTask]);
          ubusSid=sid||'';
          if(apiLogin?.ok&&apiLogin.res){
            if(apiLogin.res.sessionToken)sessionToken=String(apiLogin.res.sessionToken);
            if(!ubusSid&&apiLogin.res.ubusSid)ubusSid=String(apiLogin.res.ubusSid);
          }
          if(needAuth&&!ubusSid&&!sessionToken){
            if(!savedPassword)throw error('该 QWRT 设备已设置管理员密码，请输入 root 密码','AUTH_REJECTED');
            throw error(apiLogin?.err?.message||'QWRT 账号或密码错误（默认账号 root）','AUTH_REJECTED');
          }
        }
        authenticated=true;
        try{
          let t;
          try{t=await readTelemetry(false);}
          catch(te){
            if(te?.code==='NETWORK'&&/超时|timeout/i.test(String(te.message||''))){
              t=await readTelemetry(false);
            }else throw te;
          }
          if(!t||typeof t.modem!=='object')throw error('Air6 遥测数据结构不匹配','PROTOCOL');
          if(options.onDeviceName)options.onDeviceName('SoftBank '+spec.model);
          return {
            result:0,
            data:{modelName:'SoftBank '+spec.model},
            line:{mode:'air6',fhLine,variant:spec.variant,label:spec.label,capabilities:capabilities()}
          };
        }catch(e){
          authenticated=false;
          if(e.code==='SESSION_EXPIRED')throw error(spec.variant==='eg'?'Air6 EG 管理员密码错误或会话被拒绝':'QWRT 账号或密码错误（默认账号 root）','AUTH_REJECTED');
          throw e;
        }
      },
      async probe(){
        const auth=await apiGet('auth_status',{},8000);
        if(auth.authenticated===false){
          if(await reauth()){
            const retry=await apiGet('auth_status',{},8000);
            if(retry.authenticated!==false)return true;
          }
          authenticated=false;throw error('登录会话已过期','SESSION_EXPIRED');
        }
        return true;
      },
      async sample({fresh=false,global=false,smsBadge=false,quick=false,onOverview}={}){
        if(!authenticated)throw error('Air6 会话未登录','SESSION_EXPIRED');
        const t=await readTelemetry(fresh);
        const speed=updateSpeedFromTelemetry(t);
        const buildNormalized=(qosVal,otaVal)=>normalizeTelemetry(t,{
          variant:spec.variant,
          scan:lastScan,
          csqRssi,
          qos:qosVal||qosInfo||{},
          ledStatus:ledState,
          deviceMac,
          speed,
          capabilities:capabilities(),
          baseband,
          ota:otaVal||otaData||{}
        });
        const immediate=buildNormalized(qosInfo,otaData);
        if(typeof onOverview==='function')await onOverview(immediate);
        const runExtras=()=>Promise.all([
          !basebandProbed?probeBasebandOnce():Promise.resolve(baseband),
          probeQosAndExtras(fresh),
          readOta(false)
        ]);
        if(quick){
          if(smsBadge)emit('smsUpdate',{type:'badge',count:Number(t?.system?.unreadSms)||0}).catch(()=>{});
          runExtras().then(async([,qos,ota])=>{
            if(!authenticated||(options.isActive&&!options.isActive()))return;
            if(typeof onOverview==='function')await onOverview(buildNormalized(qos,ota));
          }).catch(()=>{});
          return immediate;
        }
        const [,qos,ota]=await runExtras();
        const normalized=buildNormalized(qos,ota);
        if(typeof onOverview==='function')await onOverview(normalized);
        if(global){
          await Promise.allSettled([controlSummary(true),globalViews(),smsBadge?emit('smsUpdate',{type:'badge',count:Number(t?.system?.unreadSms)||0}):null]);
        }else if(smsBadge){
          await emit('smsUpdate',{type:'badge',count:Number(t?.system?.unreadSms)||0});
        }
        return normalized;
      },
      async speed(){
        if(!authenticated)throw error('Air6 会话未登录','SESSION_EXPIRED');
        const t=await apiGet('telemetry',{});
        lastTelemetry=t;lastTelemetryAt=Date.now();
        return updateSpeedFromTelemetry(t);
      },
      async action(message){
        responseRequestId=typeof message.requestId==='string'?message.requestId:undefined;
        if(message.action==='air6Ota')return otaAction(message);
        if(message.action==='toggleLed')return toggleLedAction(message);
        if(message.action==='air6NetMaint')return netMaintAction(message);
        if(['air6AdvancedRead','air6AdvancedSave'].includes(message.action))return advanced(message);
        if(['air6WifiLoad','air6WifiSave'].includes(message.action))return wifiAction(message);
        if(message.action==='air6Clients'){
          try{await emit('air6ClientsData',{ok:true,rows:await loadClients()});}catch(e){await emit('air6ClientsData',{ok:false,message:e.message});if(e.code)throw e;}return;
        }
        if(message.action==='wanInfo'){
          try{await emit('air6WanData',{ok:true,items:await loadWanInfo()});}catch(e){await emit('air6WanData',{ok:false,message:e.message});if(e.code)throw e;}return;
        }
        if(message.action==='switchPage'){
          if(message.page==='control')return controlSummary();
          if(message.page==='neighbor'){
            await readCellScan(true);
            return emit('updateData',await this.sample());
          }
          if(message.page==='settings')return otaAction({kind:'status'});
          return;
        }
        if(message.action==='air6ReadControlSummary')return controlSummary();
        if(message.action==='air6ReadControls'){
          try{return await controls(message.section);}catch(e){await emit('air6WriteResult',{ok:false,message:e.message});if(e.code)throw e;return;}
        }
        if(['air6SetBands','air6SetRat','air6SetCell','air6SetCells','air6UnlockCell'].includes(message.action)){
          try{await writeControl(message);}catch(e){await emit('air6WriteResult',{ok:false,message:e.message});}return;
        }
        if(['smsList','smsGet','smsBadgeProbe','smsRead','smsSend','smsDelete'].includes(message.action))return sms(message);
        if(['air6ExtraRead','air6ExtraSave','air6TaskPreview'].includes(message.action)){
          const cb=message.action==='air6TaskPreview'?'air6TaskPreviewData':'air6ExtraData';
          return emit(cb,{ok:false,kind:message.kind,message:'当前 Air6 EG / QWRT 固件未启用该扩展功能'});
        }
        if(message.action==='firmwareCheck')return;
        if(message.action==='rebootDevice'){
          try{
            const res=await apiPost({action:'system_action',subAction:'reboot_router'},15000);
            await emit('air6RebootResult',{ok:true,message:res.message||'重启指令已下发，等待设备恢复'});
          }catch(e){
            if(spec.variant==='qwrt'&&ubusSid){
              try{await ubusCall('system','reboot',{},8000);return await emit('air6RebootResult',{ok:true,message:'重启命令已提交，等待设备恢复'});}catch(_){}
            }
            await emit('air6RebootResult',{ok:false,message:e.message||'重启结果未确认，请检查设备状态'});
          }
          return;
        }
        if(message.action==='sendAtCommand'){
          const cmd=String(message.cmd||'').trim();
          if(!/^AT/i.test(cmd))return emit('atResult',{ok:false,output:'AT 指令必须以 AT 开头'});
          try{
            const res=await apiPost({action:'run_at',cmd},15000);
            const out=Array.isArray(res.output)?res.output.join('\n'):String(res.output??(Array.isArray(res.lines)?res.lines.join('\n'):''));
            await emit('atResult',{ok:true,output:out||'(无返回内容)'});
          }catch(e){await emit('atResult',{ok:false,output:e.message});}return;
        }
        if(['getUiPrefs','setUiPrefs','getHomeCards','setHomeCards','speedUnit','smsTab'].includes(message.action))return options.platform.action(message);
        throw error('当前 Air6 固件暂不支持此操作');
      },
      request(){throw error('Air6 不支持烽火 XML 接口');},
      initialize:()=>options.platform.initialize(),
      setReconnect(){},
      controls,
      capabilities
    };
  }
  root.Air6EgQwrt={create,detect,probeEndpoint,normalizeTelemetry,buildControlsFromModem,normalizeOtaEg,parseQosResponse,parseCgcontrdpResponse,parseCsqRssi,ENDPOINTS};
  if(typeof module!=='undefined')module.exports=root.Air6EgQwrt;
})(globalThis);
