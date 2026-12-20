const fs=require('fs'),http=require('http'),cp=require('child_process'),path=require('path');
const ts=require(process.cwd()+'/node_modules/typescript');
const source=fs.readFileSync('src/lib/rtc.ts','utf8');
const bundle=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
async function test(){
 const {Call,getLocalMedia,commitInput}=exports;
 const sleep=n=>new Promise(r=>setTimeout(r,n));
 const assert=(v,label)=>{if(!v)throw Error(label);log.push(label)};
 let log=[];
 try{
 for(const drop of ['answer','hello','offer']){
 let rx=[],lost=false,hello,remote=[],states=[],blocked=false;
 const signal=i=>async(_,fn)=>{rx[i]=fn;return {send:m=>{
 if(blocked)return;
 if(m.kind==='hello')hello=m;
 if(!lost&&m.kind===drop){lost=true;return}
 setTimeout(()=>rx[1-i](m),2)},close:async()=>{}}};
 let streams=[await getLocalMedia(),await getLocalMedia(drop==='answer')];
 let peers=streams.map((s,i)=>new Call(i?'guest':'host','local',s,{onState:x=>states[i]=x,onRemoteStream:x=>{remote[i]=x;if(x){const v=document.createElement("video");v.muted=true;v.srcObject=x;v.play()}}},[],signal(i)));
 await peers[0].start();await peers[1].start();
 const wait=async()=>{for(let i=0;i<210;i++){if(states[0]==='connected'&&states[1]==='connected')return;await sleep(100)}throw Error(drop+' '+states)};
 await wait();assert(lost,drop+' loss recovered');
 let before=peers[0].pc;rx[0](hello);await sleep(200);assert(before===peers[0].pc,'duplicate ignored');
 if(drop==='answer')await commitInput(streams[1],(await getLocalMedia()).getVideoTracks()[0],peers[1]);
 await sleep(3500);
 for(let i=0;i<2;i++){
 let stats=[...(await peers[i].pc.getStats()).values()].filter(x=>x.type==='inbound-rtp');
 assert(stats.some(x=>x.kind==='audio'&&x.bytesReceived>0),'audio '+i);
 log.push(stats.map(x=>[x.kind,x.bytesReceived,x.framesDecoded]),peers[1].pc.getTransceivers().map(t=>[t.currentDirection,t.sender.track?.kind,t.sender.track?.readyState]));assert(stats.some(x=>x.kind==='video'&&x.framesDecoded>0),'video '+i);
 }
 await peers[0].forceIceRestart();await sleep(1200);await wait();
 assert(peers[0].pc.signalingState==='stable','ICE restart');
 const old=streams[0].getAudioTracks()[0],next=old.clone();
 try{await commitInput(streams[0],next,{replaceTrack:async()=>{throw Error()}})}catch{}
 assert(next.readyState==='ended'&&old.readyState==='live','rollback');
 await peers[1].hangup();await sleep(100);await peers[0].hangup();
 streams.forEach(s=>s.getTracks().forEach(t=>t.stop()));
 }
 return {ok:true,log}
 }catch(e){return {ok:false,error:String(e),log}}
}
let child;
const server=http.createServer((req,res)=>{
 if(req.url==='/result'&&req.method==='POST'){let body='';req.on('data',b=>body+=b);req.on('end',()=>{console.log(body);res.end();finish(JSON.parse(body).ok?0:1)});return}
 if(req.url!=='/'){res.writeHead(404);return res.end()}
 res.end('<script>var exports={},require=()=>({});'+bundle+';('+test.toString()+')().then(x=>fetch("/result",{method:"POST",body:JSON.stringify(x)}))<\/script>');
});
function finish(code){child.kill();server.close();process.exitCode=code;clearTimeout(timer)}
let timer=setTimeout(()=>{console.error('timeout');finish(2)},120000);
server.listen(0,'127.0.0.1',()=>{
 child=cp.spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--no-first-run','--disable-background-networking','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--user-data-dir='+path.join(require('node:os').tmpdir(),'maviruh-rtc-'+Date.now()),'http://127.0.0.1:'+server.address().port],{windowsHide:true,stdio:'ignore'});
});


