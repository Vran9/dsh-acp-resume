import {spawn} from 'node:child_process'
import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {parse} from 'yaml'
const tool=(await import(process.env.LOCAL_PLAN_MODULE || '../lib/tools.js')).asyncPlanTool()
import {bindSession,routeAsk,planPrompt} from '../../agent-autoloop/plugins/aidk-orchestration/async-plan.ts'
const base=process.argv[2]
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/)
const api=base+'/api/v1/ad-dispatch/execution'
const env=process.env
env.AD_DISPATCH_BASE_URL=base
env.DSH_EXECUTION_BASE_URL=base
env.DSH_EXECUTION_TOKEN=env.DSH_PLUGIN_TOKEN
env.DSH_EXECUTION_TENANT='default'
env.DSH_EXECUTION_CONTEXT_URL_TEMPLATE=api+'/runs/{run_id}/context'
env.TEMPORAL_NAMESPACE='default'
env.TEMPORAL_TASK_QUEUE='local-plan'
const calls=[]
const gateway=createServer(async(req,res)=>{
 let raw='';for await(const chunk of req)raw+=chunk
 let b=JSON.parse(raw)
 if(req.url.endsWith('/query'))return res.end('{"found":false,"status":"absent"}')
 calls.push(b)
 const op=b.meta.plan_op
 let output={text:b.member_id}
 if(op==='verify')output={passed:calls.filter(x=>x.meta.plan_op==='verify').length>1}
 if(op==='proposal')output={proposal:'anonymous '+calls.length}
 if(op==='peer')output={choice:'option_1'}
 if(op==='candidate') output={actions:Array.from({length:Number(b.member_id.at(-1))+1},(_,i)=>({name:'item'+i,evidence:'ref'}))}
 res.end(JSON.stringify({status:'completed',summary:'ok',output,call_id:b.call_id,attempt:b.attempt}))
})
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address().port)))
const port=await listen(gateway)
const probe=createServer()
const temporalPort=await listen(probe)
await new Promise(r=>probe.close(r))
env.TEMPORAL_ADDRESS='127.0.0.1:'+temporalPort
const start=(file,args,overrides={})=>{
 const p=spawn(file,args,{windowsHide:true,env:{...env,...overrides},stdio:['ignore','pipe','pipe']})
 p.stderr.on('data',b=>{if(/error|fail/i.test(b.toString()))console.error(b.toString().slice(0,400))})
 p.stdout.on('data',b=>{if(/error|fail/i.test(b.toString()))console.error(b.toString().slice(0,400))})
 return p
}
const server=start(env.LOCAL_TEMPORAL_BIN,['server','start-dev','--headless','--ip','127.0.0.1','--port',String(temporalPort),'--log-level','error','--dynamic-config-value','frontend.enableServerVersionCheck=false'])
let worker
const workerStart=()=>start(env.LOCAL_WORKER_BIN,[],{DSH_EXECUTION_TOKEN:env.DSH_WORKER_TOKEN,DSH_EXECUTION_EVENTS_URL:api+'/events',WORK_AGENT_GATEWAY_URL:'http://127.0.0.1:'+port})
const grants=Object.fromEntries('writer independent_reviewer intel exposure planner_a planner_b planner_c compliance quality designer mock_executor mock_archiver'.split(' ').map(k=>[k,{family:k,read_only:!k.startsWith('mock'),isolated:true}]))
if(env.LOCAL_MANAGED_RUNTIME) grants.writer.meta={source:'managed_agent',runtime_kind:'managed_acp',agent_id:'writer',agent_version:1,definition_hash:'a'.repeat(64),runtime_id:env.LOCAL_MANAGED_RUNTIME,policy_revision:1,package_path:'/local/writer/v1'}
async function get(url,token,body){
 const resp=await fetch(url,{headers:{authorization:'Bearer '+token,'Content-Type':'application/json','X-DSH-Session':'session1','X-AD-Dispatch-Tenant':'default','X-AD-Dispatch-Subject':'local'},method:body?'POST':'GET',body:body?JSON.stringify(body):undefined})
 const text=await resp.text()
 if(!resp.ok)throw Error(text.slice(0,400))
 const reply=JSON.parse(text)
 if(reply.code!==0)throw Error(text.slice(0,400))
 return reply.data
}
try{
 await sleep(3400)
 if(server.exitCode!==null)throw Error('local Temporal stopped '+server.exitCode)
 worker=workerStart()
 for(const mode of ['fixed','dynamic','hybrid']){
 const plan=parse(readFileSync(new URL('./fixtures/local-plan/'+mode+'.yaml',import.meta.url),'utf8'))
 const runId='demo-'+mode,session='session1'
 const text=' 行一\r\n原文  '
 const request={text,sha256:createHash('sha256').update(text).digest('hex')}
 const snapshot={capability:'async_decision_v1',plan,grants,...(mode==='dynamic'?{binding:{session_id:session,message_id:'message1',task_index:0}}:{})}
 await get(api+'/runs',env.DSH_DISPATCH_TOKEN,{run_id:runId,tenant:'default',subject:'local',event_type:'local.plan',business_type:'test',business_id:mode,engine:'temporal',accept_key:runId,snapshot,input:{request,scope:{},evidence:{}}})
 await bindSession({run_id:runId,subject:'local',tenant:'default',protocol_version:'1.0'},session)
 const run=async req=>JSON.parse((await tool.execute({...req,runId},{agent:{id:session},signal:new AbortController().signal})).text)
 const read=()=>get(api+'/runs/'+runId+'/context',env.DSH_PLUGIN_TOKEN)
 assert.match(planPrompt(await read()),/acp_plan/)
 const a=await run({action:'start'})
 assert.equal(a.status,'accepted')
 if(mode==='fixed')assert.equal((await run({action:'start'})).attached,true)
 let finished=false;const seen=new Set()
 for(let i=0;i<220;i++){
 await sleep(100)
 const data=await read()
 if(data.status==='succeeded'){
 const detail=await(await fetch(base+'/inspect?run='+runId)).json()
 assert.ok(detail.commands.some(c=>c.action==='terminal'))
 console.log(mode,data.status,detail.calls.length,'calls',detail.commands.length,'commands',data.result)
 finished=true;break}
 const g=data.decision
 if(!g || seen.has(g.gate_id))continue
 console.log(mode,g.kind,g.gate_id)
 seen.add(g.gate_id)
 const req={action:'resume',expectedGeneration:data.generation,decisionId:'d'+seen.size,gateId:g.gate_id}
 if(g.kind==='verify'){
 assert.equal(calls.filter(x=>x.role==='mock_archiver').length,0)
 await assert.rejects(run({...req,gateId:'wrong'}))
 Object.assign(req,{action:'request_rework',targetMemberId:'draft.build',reason:'independent review'})
 }else if(g.kind==='human'){
 await assert.rejects(run({...req,answer:'approve'}))
 if(mode==='fixed'){worker.kill();await sleep(350);worker=workerStart()}
 const ask=routeAsk('```agent-autoloop\n{"ask":[{"title":"确认","text":"演示"}]}\n```',data)
 const {options,about}=JSON.parse(ask.split('\n')[1]).ask[0]
 const card={id:1,kind:'ask',lane:'local',about,options,createdAt:new Date().toISOString()}
 for(const state of ['open','done']){
 const res=await fetch(base+'/answer?run='+runId,{method:'POST',body:JSON.stringify({...card,state,...(state==='done'?{choice:0,by:'operator'}:{})})})
 assert.equal(await res.text(),'ok')
 if(state==='open')assert.equal((await read()).status,'waiting_human')
 }
 }else if(g.kind==='planning')req.answer='["intel"]'
 else if(g.kind==='council'||g.kind==='select')req.answer=g.detail[0]
 else throw Error(JSON.stringify(g))
 assert.equal((await run(req)).status,'submitted')
 }
 if(!finished){console.error(await run({action:'status'}));throw Error('timeout '+mode)}
 }
 if(env.LOCAL_MANAGED_RUNTIME){
   const writers=calls.filter(x=>x.role==='writer')
   assert.ok(writers.length>=2)
   for(const c of writers){
     assert.equal(c.meta.managed_binding.agent_id,'writer')
     assert.equal(c.meta.managed_binding.call_id,c.call_id)
     assert.equal(c.meta.managed_binding.run_id,c.run_id)
     assert.ok(c.meta.managed_binding.grant)
   }
   console.log('verified per-call managed bindings',writers.length)
 }
 assert.equal(calls.filter(x=>x.member_id==='draft.build').length,2)
 assert.equal(calls.filter(x=>x.member_id==='draft').length,2)
 assert.equal(calls.filter(x=>x.role==='mock_archiver').length,1)
 assert.equal(calls.filter(x=>x.role==='mock_executor').length,1)
 assert.ok(calls.filter(x=>x.meta.plan_op==='peer').every(x=>Object.keys(x.input).length===2))
 assert.deepEqual(Object.keys(calls.find(x=>x.meta.plan_op==='verify').input).sort(),['candidate','evidence'])
}finally{worker?.kill();server.kill();gateway.closeAllConnections();gateway.close()}
