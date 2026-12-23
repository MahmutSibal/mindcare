const assert=require('node:assert/strict');
const ts=require('typescript'),fs=require('fs'),vm=require('vm');
const compile=(file,ctx,extra='')=>{
 const code=ts.transpileModule(fs.readFileSync(file,'utf8')+extra,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const exports={};
 vm.runInNewContext(code,{exports,require:()=>ctx,...ctx});
 return exports;
};
(async()=>{
 for(const mode of ['denied','offline','missing','ok','local','busy','double']){
  const events=[];
  const mod=compile('src/lib/sync.ts',{
   invoke:async cmd=>{events.push(cmd);if(cmd==='sync_credentials')return mode==='missing'?null:{vault:'test',token:'dummy'}},
   ensureSignedIn:async()=>{if(mode==='offline')throw Error('networkerror')},
   supabase:()=>({rpc:async fn=>{events.push(fn);return {error:mode==='denied'?{message:'denied'}:null}}})
  },'\nexport const snapshot=()=>state; export const setup=(busy:boolean)=>setState({enabled:true,busy});');
  mod.setup(mode==='busy');
  const op=mod.syncDisable(mode!=='local');
  if(mode==='double')await assert.rejects(mod.syncDisable(true));
  const ok=['ok','double','local'].includes(mode);
  if(ok)await op;else await assert.rejects(op);
  assert.equal(events.includes('sync_disable'),ok);
  assert.equal(mod.snapshot().enabled,!ok);
  assert.equal(mod.snapshot().busy,mode==='busy');
  if(ok&&mode!=='local')assert.deepEqual(events,['sync_credentials','sync_wipe','sync_disable']);
  console.log('PASS sync',mode);
 }
 for(const [urls,expected] of [[['stun:local'],true],[['turn:local'],false],[['stun:local','turns:local'],false],[[],true]]){
  const src=fs.readFileSync('src/components/workspace/useGroupCall.ts','utf8');
  const check=src.slice(src.indexOf('if (!ice.some'),src.indexOf('const room = await createGroupRoom'));
  let warned=false;
  vm.runInNewContext(check,{ice:[{urls}],setTurnWarning:()=>warned=true});
  assert.equal(warned,expected);console.log('PASS group',urls);
 }
})().catch(e=>{console.error(e);process.exitCode=1});
