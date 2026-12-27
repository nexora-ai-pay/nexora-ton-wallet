import { BridgeProvider } from '@tonconnect/bridge-sdk';
import { SessionCrypto, CHAIN } from '@tonconnect/protocol';
import { sha256, sign } from '@ton/crypto';
import {
  Address, Cell, beginCell, external, internal, loadStateInit, storeMessage, storeStateInit
} from '@ton/core';

const BRIDGE='https://connect.ton.org/bridge';
const SESSIONS='nexora_tonconnect_sessions_v1';
const MAX_MESSAGES=4;
const providers=new Map();
let context=null;

const readSessions=()=>{
  try{return JSON.parse(localStorage.getItem(SESSIONS)||'[]');}
  catch{return [];}
};
const writeSessions=(items)=>localStorage.setItem(SESSIONS,JSON.stringify(items));
const hexToBytes=(hex)=>Uint8Array.from(hex.match(/.{2}/g)||[],b=>parseInt(b,16));
const saveSession=(s)=>{
  const all=readSessions();
  const i=all.findIndex(x=>x.publicKey===s.publicKey);
  if(i<0)all.push(s);else all[i]=s;
  writeSessions(all);
};
const removeSession=(id)=>{
  writeSessions(readSessions().filter(s=>s.publicKey!==id));
  const p=providers.get(id);
  if(p){p.close().catch(()=>{});providers.delete(id);}
};
const sendError=async(provider,session,clientId,id,code,message)=>{
  await provider.send({id:String(id),error:{code,message}},session,clientId);
};

function parseConnectUrl(source=location.href){
  let u;
  try{u=new URL(source,location.href);}catch{throw Error('Invalid TON Connect URL.');}
  if(!['https:','http:','tc:'].includes(u.protocol))throw Error('Unsupported QR code. Scan a TON Connect QR code.');
  const v=u.searchParams.get('v'), id=u.searchParams.get('id'), raw=u.searchParams.get('r');
  if(!v&&!id&&!raw)return null;
  if(v!=='2'||!id||!/^[0-9a-f]{64}$/i.test(id)||!raw)throw Error('Invalid TON Connect link.');
  let request;
  try{request=JSON.parse(raw);}catch{
    try{request=JSON.parse(decodeURIComponent(raw));}
    catch{throw Error('Invalid TON Connect request data.');}
  }
  if(!request?.manifestUrl||!Array.isArray(request.items)||!request.items.some(x=>x?.name==='ton_addr'))
    throw Error('TON Connect request must include a valid ton_addr item.');
  return {clientId:id.toLowerCase(),request,traceId:u.searchParams.get('trace_id')||undefined};
}

async function loadManifest(url){
  const parsed=new URL(url);
  if(parsed.protocol!=='https:')throw Error('dApp manifest must use HTTPS.');
  let response;
  try{response=await fetch(url,{cache:'no-store',mode:'cors',credentials:'omit'});}
  catch(e){throw Error('dApp manifest network/CORS fetch failed ('+parsed.hostname+'): '+(e?.message||'Network request blocked or unavailable.'));}
  if(!response.ok)throw Error('dApp manifest returned HTTP '+response.status+' ('+parsed.hostname+').');
  let manifest;
  try{manifest=await response.json();}
  catch{throw Error('dApp manifest is not valid JSON ('+parsed.hostname+').');}
  const name=manifest.name||manifest.app_name;
  if(!name||!manifest.url||!(manifest.iconUrl||manifest.icon_url))
    throw Error('The dApp manifest is missing its name, URL or icon.');
  const appUrl=new URL(manifest.url);
  if(appUrl.protocol!=='https:')throw Error('The dApp manifest URL must use HTTPS.');
  return {name,url:manifest.url,iconUrl:manifest.iconUrl||manifest.icon_url};
}

async function createTonProof(payload,manifest){
  if(typeof payload!=='string'||payload.length<1||payload.length>4096)
    throw Error('The dApp supplied an invalid TON Proof payload.');
  const domain=new URL(manifest.url).hostname.toLowerCase();
  const domainBytes=Buffer.from(domain,'utf8');
  const workchain=Buffer.alloc(4);
  workchain.writeInt32BE(context.wallet.address.workChain,0);
  const domainLength=Buffer.alloc(4);
  domainLength.writeUInt32LE(domainBytes.length,0);
  const timestamp=Math.floor(Date.now()/1000);
  const time=Buffer.alloc(8);
  time.writeBigUInt64LE(BigInt(timestamp),0);
  const message=Buffer.concat([
    Buffer.from('ton-proof-item-v2/','utf8'),
    workchain,
    Buffer.from(context.wallet.address.hash),
    domainLength,
    domainBytes,
    time,
    Buffer.from(payload,'utf8')
  ]);
  const messageHash=await sha256(message);
  const digest=await sha256(Buffer.concat([
    Buffer.from([0xff,0xff]),
    Buffer.from('ton-connect','utf8'),
    messageHash
  ]));
  const signature=sign(digest,context.keys.secretKey);
  return {
    name:'ton_proof',
    proof:{
      timestamp,
      domain:{lengthBytes:domainBytes.length,value:domain},
      signature:signature.toString('base64'),
      payload
    }
  };
}

async function sendConnectError(clientId,traceId,code,message){
  const session=new SessionCrypto();
  const provider=await BridgeProvider.open({bridgeUrl:BRIDGE,clients:[{session,clientId}],errorListener:e=>console.error('TON Connect bridge:',e)});
  try{
    await provider.send({event:'connect_error',id:0,payload:{code,message}},session,clientId,{traceId});
  }finally{setTimeout(()=>provider.close().catch(()=>{}),1500);}
}

async function handleConnect(link){
  let manifest;
  try{manifest=await loadManifest(link.request.manifestUrl);}
  catch(e){
    try{await sendConnectError(link.clientId,link.traceId,2,e.message||'Could not load dApp manifest.');}
    catch(reportError){console.error('TON Connect error reply failed:',reportError);}
    throw Error(e.message||'dApp manifest could not be loaded.');
  }
  const allowed=window.confirm(
    'TON CONNECT CONNECTION REQUEST\n\n'+manifest.name+'\n'+manifest.url+
    '\n\nAllow this app to view your TON wallet address and request transactions?'
  );
  if(!allowed){
    await sendConnectError(link.clientId,link.traceId,300,'Connection rejected by user.');
    return;
  }

  const session=new SessionCrypto();
  const pair=session.stringifyKeypair();
  const saved={
    publicKey:pair.publicKey,secretKey:pair.secretKey,clientId:link.clientId,
    appName:manifest.name,appUrl:manifest.url,manifestUrl:link.request.manifestUrl,
    lastEventId:undefined,nextEventId:1,traceId:link.traceId
  };
  saveSession(saved);
  const provider=await openSession(saved,session);
  const init=beginCell().store(storeStateInit(context.wallet.init)).endCell().toBoc().toString('base64');
  let tonProofReply=null;
  const proofRequest=link.request.items.find(item=>item?.name==='ton_proof');
  if(proofRequest){
    const domain=new URL(manifest.url).hostname;
    const preview=String(proofRequest.payload||'').slice(0,240);
    const approved=window.confirm(
      'TON PROOF — SIGN-IN REQUEST\\n\\n'+manifest.name+'\\n'+domain+
      '\\n\\nThis is an OFF-CHAIN signature proving wallet ownership. It does NOT send TON or pay a network fee.'+
      '\\n\\nRequested payload:\\n'+preview+
      (String(proofRequest.payload||'').length>240?'…':'')+
      '\\n\\nSign this proof for this app?'
    );
    if(approved){
      try{tonProofReply=await createTonProof(proofRequest.payload,manifest);}
      catch(e){tonProofReply={name:'ton_proof',error:{code:400,message:e.message||'Could not create TON Proof.'}};}
    }else{
      tonProofReply={name:'ton_proof',error:{code:300,message:'TON Proof signing rejected by user.'}};
    }
  }
  const items=link.request.items.map(item=>{
    if(item.name==='ton_addr')return {
      name:'ton_addr',address:context.wallet.address.toRawString(),network:CHAIN.MAINNET,
      publicKey:Buffer.from(context.keys.publicKey).toString('hex'),walletStateInit:init
    };
    if(item.name==='ton_proof')return tonProofReply||{name:'ton_proof',error:{code:400,message:'Invalid TON Proof request.'}};
    return {name:item.name,error:{code:400,message:'Unsupported connect item.'}};
  });
  await provider.send({
    event:'connect',id:0,payload:{
      items,device:{
        platform:/Android/i.test(navigator.userAgent)?'android':'browser',
        appName:'nexora',appVersion:'1.0.0',maxProtocolVersion:2,
        features:['SendTransaction',{name:'SendTransaction',maxMessages:MAX_MESSAGES,extraCurrencySupported:false}]
      }
    }
  },session,link.clientId,{traceId:link.traceId});
  history.replaceState({},'',location.pathname);
  window.dispatchEvent(new CustomEvent('nexora-tonconnect-status',{detail:'Connected to '+manifest.name}));
}

async function openSession(saved,existingSession){
  const session=existingSession||new SessionCrypto({publicKey:saved.publicKey,secretKey:saved.secretKey});
  let provider;
  try{provider=await BridgeProvider.open({
    bridgeUrl:BRIDGE,
    clients:[{session,clientId:saved.clientId}],
    options:{lastEventId:saved.lastEventId,heartbeatReconnectIntervalMs:45000},
    errorListener:e=>console.error('TON Connect bridge error:',e),
    listener:event=>{
      const latest=readSessions().find(s=>s.publicKey===saved.publicKey);
      if(latest){latest.lastEventId=event.lastEventId;saveSession(latest);}
      handleAppRequest(event,session,provider,saved).catch(async e=>{
        console.error('TON Connect request error:',e);
        try{await sendError(provider,session,saved.clientId,event.id,0,e.message||'Request failed.');}catch{}
      });
    }
  });}catch(e){throw Error('TON bridge connection failed ('+BRIDGE+'): '+(e?.message||'Network request blocked or unavailable.'));}
  providers.set(saved.publicKey,provider);
  return provider;
}

async function handleAppRequest(event,session,provider,saved){
  if(!event||typeof event.id!=='string')return;
  if(event.method==='disconnect'){
    await provider.send({id:event.id,result:null},session,saved.clientId,{topic:'disconnect'});
    removeSession(saved.publicKey);
    window.dispatchEvent(new CustomEvent('nexora-tonconnect-status',{detail:'Disconnected from '+saved.appName}));
    return;
  }
  if(event.method!=='sendTransaction'){
    await sendError(provider,session,saved.clientId,event.id,400,'This wallet supports sendTransaction only.');
    return;
  }
  let tx;
  try{tx=JSON.parse(event.params?.[0]||'{}');}catch{
    await sendError(provider,session,saved.clientId,event.id,1,'Malformed transaction request.');return;
  }
  const now=Math.floor(Date.now()/1000);
  if(tx.network&&tx.network!==CHAIN.MAINNET){
    await sendError(provider,session,saved.clientId,event.id,1,'Wrong network. Nexora is connected to TON Mainnet.');return;
  }
  if(tx.from&&!Address.parse(tx.from).equals(context.wallet.address)){
    await sendError(provider,session,saved.clientId,event.id,1,'Transaction sender does not match this wallet.');return;
  }
  if(!Number.isInteger(tx.valid_until)||tx.valid_until<now){
    await sendError(provider,session,saved.clientId,event.id,1,'Transaction is expired or has no valid_until.');return;
  }
  if(!Array.isArray(tx.messages)||tx.messages.length<1||tx.messages.length>MAX_MESSAGES){
    await sendError(provider,session,saved.clientId,event.id,1,'Transaction must contain 1 to 4 messages.');return;
  }
  const messages=[];
  let total=0n;
  try{
    for(const [i,m] of tx.messages.entries()){
      if(m.extraCurrency&&Object.keys(m.extraCurrency).length)throw Error('Extra currencies are not supported by this wallet.');
      if(typeof m.amount!=='string'||!/^(0|[1-9][0-9]*)$/.test(m.amount))throw Error('Message '+(i+1)+': invalid nanotons amount.');
      const to=Address.parse(m.address||m.to);
      const value=BigInt(m.amount);
      if(value<=0n)throw Error('Message '+(i+1)+': amount must be greater than zero.');
      const body=m.payload?Cell.fromBase64(m.payload):undefined;
      const init=m.stateInit?loadStateInit(Cell.fromBase64(m.stateInit).beginParse()):undefined;
      messages.push(internal({to,value,body,init}));
      total+=value;
    }
  }catch(e){
    await sendError(provider,session,saved.clientId,event.id,1,e.message||'Invalid transaction message.');return;
  }
  const detail=messages.map((m,i)=>(i+1)+'. '+m.info.dest.toString({bounceable:false,urlSafe:true})+
    '\n   '+(Number(m.info.value.coins)/1e9).toFixed(4)+' TON').join('\n');
  const approval=window.confirm(
    'REVIEW TON TRANSACTION\n\nFrom: '+saved.appName+'\n'+saved.appUrl+
    '\n\n'+detail+'\n\nTotal: '+(Number(total)/1e9).toFixed(4)+
    ' TON\n\nApprove and sign this transaction?'
  );
  if(!approval){
    await sendError(provider,session,saved.clientId,event.id,300,'Transaction rejected by user.');return;
  }
  try{
    const opened=context.client.open(context.wallet);
    const seqno=await opened.getSeqno();
    const balance=await context.client.getBalance(context.wallet.address);
    if(balance<total+context.feeBuffer)throw Error('Insufficient TON balance including fee reserve.');
    const transfer=context.wallet.createTransfer({
      seqno,secretKey:context.keys.secretKey,messages,timeout:Math.min(tx.valid_until,now+300)
    });
    const externalMessage=beginCell().store(storeMessage(external({to:context.wallet.address,body:transfer}))).endCell();
    const boc=externalMessage.toBoc();
    await context.client.sendFile(boc);
    await provider.send({id:event.id,result:Buffer.from(boc).toString('base64')},session,saved.clientId,{topic:'sendTransaction'});
    window.dispatchEvent(new CustomEvent('nexora-tonconnect-status',{detail:'Transaction submitted for '+saved.appName}));
  }catch(e){
    await sendError(provider,session,saved.clientId,event.id,0,e.message||'Transaction could not be signed or broadcast.');
  }
}

export async function connectTonConnectUrl(value){
  const link=parseConnectUrl(value);
  if(!link)throw Error('This QR code does not contain a TON Connect v2 request.');
  if(!context)throw Error('Unlock your wallet before connecting to a dApp.');
  await handleConnect(link);
}

export async function startTonConnect(walletContext){
  context=walletContext;
  for(const saved of readSessions()){
    try{await openSession(saved);}catch(e){console.error('TON Connect restore failed:',e);}
  }
  let link;
  try{link=parseConnectUrl();}catch(e){window.alert(e.message);return;}
  if(link){
    try{await handleConnect(link);}catch(e){window.alert('TON Connect: '+(e.message||'Connection failed.'));}
  }
}

export async function stopTonConnect(){
  for(const p of providers.values())await p.close().catch(()=>{});
  providers.clear();
  context=null;
}

export async function disconnectTonConnect(publicKey){
  const saved=readSessions().find(s=>s.publicKey===publicKey);
  if(!saved)return;
  const session=new SessionCrypto({publicKey:saved.publicKey,secretKey:saved.secretKey});
  const provider=providers.get(publicKey);
  if(provider){
    await provider.send({event:'disconnect',id:saved.nextEventId++,payload:{reason:'user_disconnected'}},session,saved.clientId);
  }
  removeSession(publicKey);
}
export function getTonConnectSessions(){
  return readSessions().map(s=>({id:s.publicKey,name:s.appName,url:s.appUrl}));
}
