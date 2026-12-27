import './polyfills.js';
import './style.css';
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import slip10 from 'micro-key-producer/slip10.js';
import { keyPairFromSeed } from '@ton/crypto';
import { Address, toNano, internal } from '@ton/core';
import { WalletContractV3R2, TonClient } from '@ton/ton';
import { startTonConnect, stopTonConnect, getTonConnectSessions, disconnectTonConnect, connectTonConnectUrl } from './tonconnect.js';

const TARGET='UQBWZ2QNCZPOo0JKs430gNMT5RMi91B2S2NRopumbuJrQHBC';
const PATH="m/44'/607'/0'/0'";
const STORAGE='nexora_wallet_encrypted_v1';
const ENDPOINT='https://toncenter.com/api/v2/jsonRPC';
const PIN_GUARD='nexora_pin_guard_v1';
const IDLE_LOCK_MS=5*60*1000;
let idleTimer=null;
const app=document.querySelector('#app');

function showFatalError(message){
  if(!app) return;
  app.innerHTML='';
  const box=document.createElement('pre');
  box.style.cssText='white-space:pre-wrap;padding:24px;color:#fff;background:#351515;border-radius:12px;margin:20px;font-size:13px;';
  box.textContent='NEXORA WALLET ERROR\\n\\n'+message;
  app.append(box);
}
window.addEventListener('error',e=>showFatalError(e.message||'Unknown application error'));
window.addEventListener('unhandledrejection',e=>showFatalError(e.reason?.message||String(e.reason)));


let wallet=null;
let keys=null;
let address=null;
let client=null;
let busy=false;

const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

function derive(mnemonic){
 const seed=mnemonicToSeedSync(mnemonic,'');
 const root=slip10.fromMasterSeed(seed);
 const child=root.derive(PATH);
 keys=keyPairFromSeed(Buffer.from(child.privateKey));
 wallet=WalletContractV3R2.create({
  workchain:0,
  publicKey:keys.publicKey,
  walletId:698983191
 });
 address=wallet.address.toString({bounceable:false,urlSafe:true});
 if(address!==TARGET) throw Error('Wallet address does not match the verified address.');
 return address;
}

async function keyFromPin(pin,salt){
 const material=await crypto.subtle.importKey(
  'raw',new TextEncoder().encode(pin),'PBKDF2',false,['deriveKey']
 );
 return crypto.subtle.deriveKey(
  {name:'PBKDF2',salt,iterations:310000,hash:'SHA-256'},
  material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']
 );
}

async function encrypt(phrase,pin){
 const salt=crypto.getRandomValues(new Uint8Array(16));
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const key=await keyFromPin(pin,salt);
 const data=await crypto.subtle.encrypt(
  {name:'AES-GCM',iv},key,new TextEncoder().encode(phrase)
 );
 localStorage.setItem(STORAGE,JSON.stringify({
  salt:Array.from(salt),iv:Array.from(iv),
  data:Array.from(new Uint8Array(data))
 }));
}

async function decrypt(pin){
 const saved=JSON.parse(localStorage.getItem(STORAGE));
 const key=await keyFromPin(pin,new Uint8Array(saved.salt));
 const plain=await crypto.subtle.decrypt(
  {name:'AES-GCM',iv:new Uint8Array(saved.iv)},
  key,new Uint8Array(saved.data)
 );
 return new TextDecoder().decode(plain);
}

function setupClient(){
 client=new TonClient({endpoint:ENDPOINT});
}

function money(n){
 return (Number(n)/1e9).toFixed(4);
}

async function refresh(){
 const balance=document.querySelector('#balance');
 const status=document.querySelector('#status');
 if(!client||!wallet)return;
 try{
  const amount=await client.getBalance(wallet.address);
  if(balance) balance.textContent=money(amount)+' TON';
  if(status) status.textContent='Network connected';
  const list=document.querySelector('#history');
  if(list){
   const txs=await client.getTransactions(wallet.address,{limit:8});
   list.innerHTML=txs.length?txs.map(tx=>{
    const incoming=tx.inMessage?.info?.type==='internal' &&
      tx.inMessage.info.dest.equals(wallet.address);
    const value=tx.inMessage?.info?.type==='internal'
      ?money(tx.inMessage.info.value.coins):'0';
    const date=new Date(tx.now*1000).toLocaleString();
    return `<div class="tx"><div><b>${incoming?'Received':'Transaction'}</b><small>${esc(date)}</small></div><strong>${incoming?'+':'−'}${value} TON</strong></div>`;
   }).join(''):'<p class="muted">No transactions found.</p>';
  }
 }catch(e){
  console.error('NEXORA RPC ERROR:',e);
  if(status)status.textContent='RPC ERROR: '+(e?.message||String(e));
  if(balance && balance.textContent==='Loading...') balance.textContent='Unable to load';
 }
}

function renderTonConnectSessions(){
 const host=document.querySelector('#tc-sessions');
 if(!host)return;
 const sessions=getTonConnectSessions();
 host.innerHTML=sessions.length?sessions.map(s=>`<div class="item"><span>${esc(s.name)}<small>${esc(s.url)}</small></span><button class="text-btn" data-tc-disconnect="${esc(s.id)}">Disconnect</button></div>`).join(''):'<p class="muted">No dApps connected.</p>';
 host.querySelectorAll('[data-tc-disconnect]').forEach(btn=>btn.onclick=async()=>{
  if(!window.confirm('Disconnect '+btn.parentElement.querySelector('span').textContent+'?'))return;
  await disconnectTonConnect(btn.dataset.tcDisconnect);renderTonConnectSessions();
 });
}
function activateTonConnect(){
 startTonConnect({wallet,keys,client,feeBuffer:toNano('0.15')})
  .then(renderTonConnectSessions).catch(e=>console.error('TON Connect start failed:',e));
}
window.addEventListener('nexora-tonconnect-status',e=>{
 const status=document.querySelector('#tc-status');
 if(status)status.textContent=e.detail||'TON Connect updated';
 renderTonConnectSessions();
});

function renderHome(){
 app.innerHTML=`
 <main class="shell">
  <header class="top">
   <div class="brand"><div class="mark">N</div><div><b>NEXORA</b><small>TON WALLET</small></div></div>
   <span class="network">MAINNET</span>
  </header>
  <section class="hero">
   <p class="eyebrow">YOUR TON. YOUR CONTROL.</p>
   <h1>Welcome<br><em>to Nexora.</em></h1>
   <div class="balance-card">
    <small>TOTAL TON BALANCE</small>
    <h2 id="balance">Loading...</h2>
    <p id="status">Connecting to TON network...</p>
   </div>
  </section>
  <section class="panel">
   <div class="panel-head"><b>Your wallet address</b><span class="ok">VERIFIED</span></div>
   <code class="address-text">${esc(address)}</code>
   <button class="secondary full" id="copy">Copy address</button>
  </section>
  <section class="actions">
   <button class="primary" id="receive">Receive TON</button>
   <button class="primary" id="send-open">Send TON</button>
  </section>
  <section class="panel">
   <div class="panel-head"><b>Recent activity</b><button class="text-btn" id="refresh">Refresh</button></div>
   <div id="history"><p class="muted">Loading transactions...</p></div>
  </section>
  <section class="panel">
   <div class="panel-head"><b>TON Connect</b><span class="ok">V2</span></div>
   <p class="muted">Scan a dApp QR code with this wallet, or open its TON Connect link. Every connection, proof and transaction requires your approval.</p>
   <button class="primary full" id="scan-qr">Scan dApp QR code</button>
   <p id="tc-status" class="notice">Ready to connect to a dApp.</p>
   <div id="tc-sessions"><p class="muted">Loading connected dApps...</p></div>
  </section>
  <section class="panel">
   <b>Security</b>
   <div class="item"><span>Address verification</span><strong class="ok">MATCHED</strong></div>
   <div class="item"><span>Local encryption</span><strong class="ok">AES-256</strong></div>
   <div class="item"><span>Recovery phrase on server</span><strong class="ok">NEVER</strong></div>
   <button class="secondary full" id="lock">Lock wallet</button>
  </section>
  <footer>NEXORA · SELF CUSTODY WALLET</footer>
 </main>
 <div id="modal"></div>`;

 document.querySelector('#copy').onclick=async()=>{
  await navigator.clipboard.writeText(address);
  document.querySelector('#copy').textContent='Copied!';
 };
 document.querySelector('#receive').onclick=showReceive;
 document.querySelector('#send-open').onclick=showSend;
 document.querySelector('#refresh').onclick=refresh;
 document.querySelector('#scan-qr').onclick=showQrScanner;
 document.querySelector('#lock').onclick=()=>{
  secureLock();
 };
 refresh();
 renderTonConnectSessions();
 activateTonConnect();
 resetIdleLock();
}

let qrStream=null,qrFrame=0,qrActive=false;
function stopQrScanner(){
 qrActive=false;
 if(qrFrame)cancelAnimationFrame(qrFrame);
 qrFrame=0;
 if(qrStream){qrStream.getTracks().forEach(track=>track.stop());qrStream=null;}
}
function showQrScanner(){
 stopQrScanner();
 document.querySelector('#modal').innerHTML=`
 <div class="overlay"><section class="dialog">
 <button class="close" id="qr-close">×</button>
 <p class="eyebrow">TON CONNECT</p><h2>Scan dApp QR</h2>
 <p class="muted">Open Connect Wallet → QR code on the dApp, then point your camera at the code.</p>
 <div class="qr-camera"><video id="qr-video" autoplay muted playsinline></video></div>
 <p id="qr-message" class="notice">Starting camera…</p>
 <label for="qr-link">Or paste TON Connect link</label>
 <input id="qr-link" type="url" placeholder="tc://… or https://…/ton-connect…">
 <button class="secondary full" id="qr-open">Connect using link</button>
 <p class="notice">Only scan a QR code from a dApp you trust. Check the app name before approving.</p>
 </section></div>`;
 document.querySelector('#qr-close').onclick=()=>{stopQrScanner();closeModal();};
 document.querySelector('#qr-open').onclick=async()=>{
  const value=document.querySelector('#qr-link').value.trim();
  if(!value){document.querySelector('#qr-message').textContent='Paste a TON Connect link first.';return;}
  stopQrScanner();closeModal();
  try{await connectTonConnectUrl(value);}catch(e){window.alert('TON Connect: '+(e.message||'Invalid link.'));}
 };
 startQrCamera();
}
async function startQrCamera(){
 const status=document.querySelector('#qr-message');
 const video=document.querySelector('#qr-video');
 if(!status||!video)return;
 if(!navigator.mediaDevices?.getUserMedia){status.textContent='Camera access is unavailable in this browser. Paste the TON Connect link below.';return;}
 if(!('BarcodeDetector' in window)){status.textContent='QR camera scanning is not supported by this browser. Paste the TON Connect link below.';return;}
 try{
  const detector=new BarcodeDetector({formats:['qr_code']});
  qrStream=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:'environment'}}});
  video.srcObject=qrStream;
  await video.play();
  qrActive=true;status.textContent='Camera ready. Point it at the dApp QR code.';
  const scan=async()=>{
   if(!qrActive||!video.isConnected)return;
   try{
    if(video.readyState>=2){
     const codes=await detector.detect(video);
     if(codes.length&&codes[0].rawValue){
      const value=codes[0].rawValue.trim();
      stopQrScanner();closeModal();
      try{await connectTonConnectUrl(value);}catch(e){window.alert('TON Connect: '+(e.message||'Invalid QR code.'));}
      return;
     }
    }
   }catch(e){console.warn('QR detection:',e);}
   if(qrActive)qrFrame=requestAnimationFrame(scan);
  };
  qrFrame=requestAnimationFrame(scan);
 }catch(e){
  stopQrScanner();
  if(status)status.textContent='Could not start camera: '+(e.message||'Permission denied')+'. Allow camera access or paste the TON Connect link below.';
 }
}
function showReceive(){
 document.querySelector('#modal').innerHTML=`
 <div class="overlay"><section class="dialog">
 <button class="close" id="close">×</button>
 <p class="eyebrow">RECEIVE ASSETS</p><h2>Receive TON</h2>
 <p class="muted">Send TON to this verified wallet address.</p>
 <code class="address-text">${esc(address)}</code>
 <button class="primary full" id="copy-receive">Copy address</button>
 <p class="notice">Only send assets on the TON network to this address.</p>
 </section></div>`;
 document.querySelector('#close').onclick=closeModal;
 document.querySelector('#copy-receive').onclick=async()=>{
  await navigator.clipboard.writeText(address);
  document.querySelector('#copy-receive').textContent='Copied!';
 };
}

function showSend(){
 const rows=Array.from({length:4},(_,i)=>`<div class="batch-row">
  <label>Recipient ${i+1}</label>
  <input class="batch-recipient" data-index="${i}" placeholder="TON address" autocomplete="off">
  <label>Amount (TON)</label>
  <input class="batch-amount" data-index="${i}" type="number" min="0.01" step="0.000000001" placeholder="0.00" inputmode="decimal">
 </div>`).join('');
 document.querySelector('#modal').innerHTML=`
 <div class="overlay"><section class="dialog">
 <button class="close" id="close">×</button>
 <p class="eyebrow">TRANSFER ASSETS</p><h2>Send TON</h2>
 <p class="muted">Add 1 to 4 recipients. All messages are submitted in one wallet transaction.</p>
 ${rows}
 <p class="notice">Review every address and amount. Network fees apply. Recipient executions are not atomic; one transfer can fail while another succeeds.</p>
 <button class="primary full" id="send">Review & sign batch</button>
 <p id="sendmsg" class="notice"></p>
 </section></div>`;
 document.querySelector('#close').onclick=closeModal;
 document.querySelector('#send').onclick=sendTon;
}
function closeModal(){
 document.querySelector('#modal').innerHTML='';
}

async function sendTon(){
 if(busy)return;
 const btn=document.querySelector('#send');
 const msg=document.querySelector('#sendmsg');
 try{
  const recipientInputs=[...document.querySelectorAll('.batch-recipient')];
  const amountInputs=[...document.querySelectorAll('.batch-amount')];
  const messages=[];
  const seen=[];
  for(let i=0;i<recipientInputs.length;i++){
   const rawAddress=recipientInputs[i].value.trim();
   const rawAmount=amountInputs[i].value.trim();
   if(!rawAddress && !rawAmount) continue;
   if(!rawAddress || !rawAmount) throw Error(`Complete both fields for recipient ${i+1}.`);
   let dest;
   try{dest=Address.parse(rawAddress);}catch{throw Error(`Recipient ${i+1}: invalid TON address.`);}
   if(dest.equals(wallet.address)) throw Error(`Recipient ${i+1}: cannot send to this same wallet.`);
   if(seen.some(a=>a.equals(dest))) throw Error(`Recipient ${i+1}: duplicate recipient address.`);
   if(!/^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(rawAmount))
    throw Error(`Recipient ${i+1}: enter a valid amount with up to 9 decimal places.`);
   let value;
   try{value=toNano(rawAmount);}catch{throw Error(`Recipient ${i+1}: invalid TON amount.`);}
   if(value<toNano('0.01')) throw Error(`Recipient ${i+1}: minimum amount is 0.01 TON.`);
   seen.push(dest);
   messages.push({to:dest,value});
  }
  if(messages.length===0) throw Error('Enter at least one recipient and amount.');
  if(messages.length>4) throw Error('Maximum 4 messages per transaction.');
  const total=messages.reduce((sum,m)=>sum+m.value,0n);
  // This is a safety buffer, not a live network-fee quotation.
  const feeBuffer=toNano('0.15');
  const formatted=messages.map((m,i)=>`${i+1}. ${m.to.toString({bounceable:false,urlSafe:true})} — ${money(m.value)} TON`).join('\n');
  if(!window.confirm(`Confirm ONE wallet transaction with ${messages.length} message(s)?\n\n${formatted}\n\nTotal to recipients: ${money(total)} TON\nMinimum balance buffer: 0.15 TON (not an exact fee quote)\n\nNetwork fees vary. Continue to sign?`)) return;
  busy=true;
  if(btn)btn.disabled=true;
  msg.textContent='Checking balance and preparing one batch transaction...';
  const opened=client.open(wallet);
  const seqno=await opened.getSeqno();
  const balance=await client.getBalance(wallet.address);
  if(balance<total+feeBuffer)
   throw Error('Insufficient balance. Keep at least 0.15 TON in addition to the recipient amounts; actual network fees may require more.');
  await opened.sendTransfer({
   seqno,
   secretKey:keys.secretKey,
   messages:messages.map(m=>internal({to:m.to,value:m.value}))
  });
  msg.textContent=`Batch submitted to the TON network: ${messages.length} message(s) in one wallet transaction. Wait for on-chain confirmation and verify each recipient; batches are not atomic.`;
  setTimeout(refresh,10000);
 }catch(e){
  if(msg)msg.textContent='Transfer not completed: '+(e?.message||'Please try again.');
 }finally{
  busy=false;
  if(btn)btn.disabled=false;
 }
}
function clearSecrets(){
 try{if(keys?.secretKey) keys.secretKey.fill(0);}catch{}
 keys=null;wallet=null;address=null;client=null;
}
function secureLock(){
 if(idleTimer) clearTimeout(idleTimer);
 stopTonConnect().catch(e=>console.error('TON Connect shutdown failed:',e));
 clearSecrets();
 closeModal();
 renderLock();
}
function resetIdleLock(){
 if(!wallet)return;
 if(idleTimer) clearTimeout(idleTimer);
 idleTimer=setTimeout(secureLock,IDLE_LOCK_MS);
}
['pointerdown','keydown','touchstart','click'].forEach(evt=>window.addEventListener(evt,resetIdleLock,{passive:true}));
function pinGuard(){
 try{return JSON.parse(localStorage.getItem(PIN_GUARD)||'{"failures":0,"until":0}');}
 catch{return {failures:0,until:0};}
}
function recordPinFailure(){
 const g=pinGuard();g.failures=Math.min(10,(g.failures||0)+1);
 g.until=Date.now()+Math.min(15*60*1000,Math.pow(2,Math.max(0,g.failures-3))*15000);
 localStorage.setItem(PIN_GUARD,JSON.stringify(g));
 return g;
}
function clearPinFailures(){localStorage.removeItem(PIN_GUARD);}

function renderLock(){
 app.innerHTML=`
 <main class="shell">
 <header class="top"><div class="brand"><div class="mark">N</div><div><b>NEXORA</b><small>TON WALLET</small></div></div></header>
 <section class="hero"><p class="eyebrow">SECURE ACCESS</p><h1>Unlock<br><em>wallet.</em></h1></section>
 <section class="panel">
 <label>Wallet PIN</label>
 <input id="pin" type="password" inputmode="numeric" placeholder="Enter your PIN">
 <button class="primary full" id="unlock">Unlock wallet</button>
 <p id="msg" class="notice"></p>
 </section></main>`;
 document.querySelector('#unlock').onclick=async()=>{
  const pin=document.querySelector('#pin').value;
  const msg=document.querySelector('#msg');
  if(pin.length<6){msg.textContent='PIN must contain at least 6 characters.';return;}
  const guard=pinGuard();
  if(guard.until>Date.now()){
   msg.textContent=`Too many attempts. Try again in ${Math.ceil((guard.until-Date.now())/1000)} seconds.`;return;
  }
  try{
   const phrase=await decrypt(pin);
   derive(phrase);
   clearPinFailures();
   setupClient();
   renderHome();
   resetIdleLock();
  }catch(e){
   const g=recordPinFailure();
   msg.textContent=g.until>Date.now()?'Incorrect PIN. Temporary lockout activated.':'Incorrect PIN or wallet verification failed.';
  }
 };
}

function renderImport(){
 app.innerHTML=`
 <main class="shell">
 <header class="top"><div class="brand"><div class="mark">N</div><div><b>NEXORA</b><small>TON WALLET</small></div></div><span class="network">LOCAL ONLY</span></header>
 <section class="hero"><p class="eyebrow">SELF CUSTODY</p><h1>Import<br><em>your wallet.</em></h1>
 <p class="muted">Your recovery phrase is processed locally and encrypted on this device.</p></section>
 <section class="panel">
 <label>12-word BIP39 recovery phrase</label>
 <textarea id="phrase" rows="4" placeholder="Enter your 12 words"></textarea>
 <label>Create PIN</label><input id="pin" type="password" inputmode="numeric" placeholder="Minimum 6 characters">
 <label>Confirm PIN</label><input id="confirm" type="password" inputmode="numeric" placeholder="Repeat PIN">
 <button class="primary full" id="import">Verify & import wallet</button>
 <p id="msg" class="notice">Your phrase never leaves this device.</p>
 </section></main>`;
 document.querySelector('#import').onclick=async()=>{
  const phrase=document.querySelector('#phrase').value.normalize('NFKD').trim().toLowerCase().replace(/\s+/g,' ');
  const pin=document.querySelector('#pin').value;
  const confirm=document.querySelector('#confirm').value;
  const msg=document.querySelector('#msg');
  if(phrase.split(' ').length!==12||!validateMnemonic(phrase,wordlist)){
   msg.textContent='Invalid 12-word BIP39 phrase.';return;
  }
  if(pin.length<6){msg.textContent='PIN must contain at least 6 characters.';return;}
  if(pin!==confirm){msg.textContent='PINs do not match.';return;}
  const btn=document.querySelector('#import');
  btn.disabled=true;msg.textContent='Verifying wallet locally...';
  try{
   derive(phrase);
   await encrypt(phrase,pin);
   document.querySelector('#phrase').value='';
   clearPinFailures();
   setupClient();
   renderHome();
   resetIdleLock();
  }catch(e){
   msg.textContent=e.message||'Import failed.';
   btn.disabled=false;
  }
 };
}

if(!crypto.subtle){
 app.textContent='Secure browser context required. Open this wallet through HTTPS or localhost.';
}else if(localStorage.getItem(STORAGE)){
 renderLock();
}else{
 renderImport();
}

// Nexora PWA service worker (GitHub Pages subpath)
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/nexora-ton-wallet/sw.js', {
      scope: '/nexora-ton-wallet/'
    }).catch(error => console.error('Service worker registration failed:', error));
  });
}
