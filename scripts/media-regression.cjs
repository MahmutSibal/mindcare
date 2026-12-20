const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const ts = require(process.cwd() + "/node_modules/typescript");

function load(src, context) {
  const ctx = { exports: {}, require: () => ({}), ...context };
  const code = ts.transpileModule(src, {compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS
  }}).outputText;
  vm.runInNewContext(code, ctx);
  return ctx.exports;
}

async function main() {
  const timers = new Map(), states = [], requests = [];
  let time = 0, id = 0;
  const media = { mediaDevices: { getSupportedConstraints:()=>({}), getUserMedia: async opts => {
    if (opts.video) throw {name: "NotAllowedError"};
    return "audio";
  }}};
  const {Call, getLocalMedia, commitInput} = load(fs.readFileSync("src/lib/rtc.ts","utf8"), {
    crypto, navigator: media,
    setTimeout(fn, ms) {timers.set(++id, [time+ms,fn]); return id},
    clearTimeout(k) {timers.delete(k)}
  });
  const call = new Call("guest","local",{}, {
    onState: state => states.push(state), onRemoteStream() {}
  }, [], async () => ({send: m => requests.push(m), close: async () => {}}));
  await call.start();
  for (let i=0; i<3; i++) {
    const [key,[at,fn]] = timers.entries().next().value;
    timers.delete(key);
    time = at;
    fn();
  }
  assert.equal(time,18000);
  assert.equal(requests.length,3);
  assert.equal(new Set(requests.map(m=>m.attempt)).size,1);
  assert.equal(states.at(-1),"failed");
  call.retryJoin();
  assert.notEqual(requests.at(-1).attempt,requests[0].attempt);
  await call.hangup();
  assert.equal(timers.size,0);
  console.log("PASS bounded retry, manual retry and cleanup");
  await assert.rejects(getLocalMedia());
  assert.equal(await getLocalMedia(true),"audio");
  console.log("PASS explicit audio-only permission fallback");
  let active=true, stopped=false;
  const old={kind:"audio",stop(){active=false}};
  const next={kind:"audio",enabled:false,stop(){stopped=true}};
  const stream={getTracks:()=>[old],removeTrack(){},addTrack(){}};
  await assert.rejects(commitInput(stream,next,{replaceTrack:async()=>{throw Error()}}));
  assert.ok(active && stopped);
  await commitInput(stream,{...next},{replaceTrack:async(_,track)=>assert.equal(track.enabled,false)});
  assert.equal(active,false);
  console.log("PASS rejected input rollback and muted replacement");
  const src=fs.readFileSync("patient/PatientApp.tsx","utf8");
  const flip=src.slice(src.indexOf("const flipCamera ="),src.indexOf("const recover = useInputRecovery"));
  let cam=true,tracks=[{stop(){}}],busy=false;
  const {flipCamera}=load("export "+flip,{
    local:{getVideoTracks:()=>tracks,removeTrack:()=>tracks.pop()},
    flipping:false,setFlipping:v=>busy=v,camOn:true,setCamOn:v=>cam=v,
    facing:"user",setFacing(){},callRef:{},t:x=>x,setError(){},navigator:media
  });
  await flipCamera();
  assert.equal(tracks.length,0);
  assert.equal(cam,false);
  assert.equal(busy,false);
  console.log("PASS both cameras unavailable");
}
main().catch(e=>{console.error(e);process.exitCode=1});

