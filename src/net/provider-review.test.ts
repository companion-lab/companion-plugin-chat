import {beforeEach,afterEach,describe,it,expect,vi} from "vitest";
import {OpenAIProvider} from "./providers/openai";
import {AnthropicProvider} from "./providers/anthropic";
import {GeminiProvider} from "./providers/gemini";
import {RouterClient} from "./ws";
import {setAskUserHandler,clearAskUserHandler} from "./ask-user";
import type {ToolBudgetPolicy} from "./loop";
const m=vi.hoisted(()=>({fetch:vi.fn(),execute:vi.fn()}));
vi.mock("./fetch",async original=>({...await original<any>(),doFetch:m.fetch}));
vi.mock("./tools",async original=>{const actual=await original<any>();return {...actual,
 fetchMcpTools:async()=>[{qualified:"catalog__read",name:"read",description:"Read fixture",schema:{type:"object"}}],
 mcpSystemHint:()=>"",isToolDisabled:()=>false,
 execMcpCall:(...args:any[])=>args[0]==="builtin__ask_user"?actual.execMcpCall(...args):m.execute(...args),
}});
type Call={name:string;args?:unknown};
function response(kind:string,calls:Call[]=[],text="",json=false):Response {
 let raw:any,chunks:any[];
 if(kind==="openai"){
  const tool_calls=calls.map((c,i)=>({id:`call-${i}`,type:"function",function:{name:c.name,arguments:JSON.stringify(c.args??{})}}));
  raw={choices:[{message:{content:text,tool_calls}}]};
  chunks=[{choices:[{delta:{content:text,tool_calls:tool_calls.map((c,index)=>({...c,index}))}}]}];
 }else if(kind==="anthropic"){
  raw={content:[{type:"text",text},...calls.map((c,i)=>({type:"tool_use",id:`call-${i}`,name:c.name,input:c.args??{}}))]};
  chunks=raw.content.flatMap((b:any,index:number)=>[
   {type:"content_block_start",index,content_block:{...b,text:""}},
   {type:"content_block_delta",index,delta:b.type==="tool_use"?{type:"input_json_delta",partial_json:JSON.stringify(b.input)}:{type:"text_delta",text:b.text}},
  ]);
 }else{
  raw={candidates:[{content:{parts:[{text},...calls.map(c=>({functionCall:{name:c.name,args:c.args??{}}}))]}}]};chunks=[raw];
 }
 if(json)return new Response(JSON.stringify(raw),{headers:{"content-type":"application/json; charset=utf-8"}});
 const bytes=new TextEncoder().encode(chunks.map(c=>`data: ${JSON.stringify(c)}\n\n`).join("")+"data: [DONE]\n\n");
 return new Response(new ReadableStream({start(controller){for(let i=0;i<bytes.length;i+=7)controller.enqueue(bytes.slice(i,i+7));controller.close()}}),{headers:{"content-type":"text/event-stream; charset=utf-8"}});
}
const calls=(n:number,offset=0)=>Array.from({length:n},(_,i)=>({name:"catalog__read",args:{n:offset+i}}));
const constructors={openai:OpenAIProvider,anthropic:AnthropicProvider,gemini:GeminiProvider};
const cfg={url:"http://fixture.invalid",apiKey:"",model:"fixture"};
const messages=[{role:"user" as const,content:"Read fixture items"}];
beforeEach(()=>{m.fetch.mockReset();m.execute.mockReset().mockImplementation(async(_tool,args)=>JSON.stringify({result:`receipt-${args.n}`}));delete (globalThis as any).__companion_host__});
afterEach(()=>{delete (globalThis as any).__companion_host__});
for(const [kind,Provider]of Object.entries(constructors))describe(`${kind} upstream review`,()=>{
 const run=(toolBudget:Partial<ToolBudgetPolicy>={maxActionSteps:2,maxToolCalls:4,maxProviderRetries:2})=>new Provider({...cfg,toolBudget}).chat({messages,signal:new AbortController().signal});
 const ordinary=(body:any)=>kind==="openai"?body.tools?.some((t:any)=>t.function.name==="catalog__read"):kind==="anthropic"?body.tools?.some((t:any)=>t.name==="catalog__read"):body.tools?.some((t:any)=>t.functionDeclarations?.some((f:any)=>f.name==="catalog__read"));
 it("exact-fit call budget keeps results and explains the terminal request",async()=>{
  m.fetch.mockResolvedValueOnce(response(kind,calls(2))).mockImplementationOnce(async(_url,req)=>{
   const body=JSON.parse(req.body);expect(ordinary(body)).toBeFalsy();expect(req.body).toContain("Tool invocation limit reached");expect(req.body).toContain("receipt-0");expect(req.body).toContain("receipt-1");expect(req.body).toContain("unknown outcomes");
   return response(kind,[],"Both reads returned data; no other actions were performed.");
  });
  expect((await run({maxToolCalls:2,maxActionSteps:5})).text).toContain("Both reads");expect(m.execute).toHaveBeenCalledTimes(2);expect(m.fetch).toHaveBeenCalledTimes(2);
 });
 it("rejects all three calls with two slots remaining then synthesizes from prior results",async()=>{
  m.fetch.mockResolvedValueOnce(response(kind,calls(2))).mockResolvedValueOnce(response(kind,calls(3,10))).mockImplementationOnce(async(_url,req)=>{
   expect(ordinary(JSON.parse(req.body))).toBeFalsy();expect(req.body).toContain("entire batch of 3");expect(req.body).toContain("2 slots remaining");expect(req.body).toContain("receipt-0");expect(req.body).not.toContain('"n":10');return response(kind,[],"Items 0 and 1 were read; items 10–12 were not attempted.");
  });
  expect((await run({maxToolCalls:4,maxActionSteps:6})).text).toContain("not attempted");expect(m.execute.mock.calls.map(c=>c[1].n)).toEqual([0,1]);expect(m.fetch).toHaveBeenCalledTimes(3);
 });
 for(const json of [false,true])it(`terminal tools are ignored and useful partial text is kept (${json?"JSON":"real SSE"})`,async()=>{
  m.fetch.mockResolvedValueOnce(response(kind,calls(1),"",json)).mockImplementationOnce(async(_url,req)=>{
   expect(ordinary(JSON.parse(req.body))).toBeFalsy();return response(kind,calls(1,99),"The first read returned data; the remaining action was not run.",json);
  });
  expect((await run({maxActionSteps:1})).text).toBe("The first read returned data; the remaining action was not run.");expect(m.execute).toHaveBeenCalledTimes(1);expect(m.fetch).toHaveBeenCalledTimes(2);
 });
 it("empty terminal text plus repeated tools returns a finite unknown-outcome message",async()=>{
  m.fetch.mockImplementation(()=>response(kind,calls(1)));
  const result=await run({maxActionSteps:1});expect(result.text).toContain("limit reached");expect(result.text).toContain("unknown action outcomes are not confirmed");expect(m.execute).toHaveBeenCalledTimes(1);expect(m.fetch).toHaveBeenCalledTimes(2);
 });
 it("honors a smaller action policy without charging the synthesis step",async()=>{
  m.fetch.mockResolvedValueOnce(response(kind,calls(1))).mockResolvedValueOnce(response(kind,calls(1,1))).mockResolvedValueOnce(response(kind,[],"partial done"));
  expect((await run({maxActionSteps:2,maxToolCalls:9})).text).toBe("partial done");expect(m.execute).toHaveBeenCalledTimes(2);expect(m.fetch).toHaveBeenCalledTimes(3);
 });
 it("honors a larger action policy instead of an architectural eight-step cap",async()=>{
  let n=0;m.fetch.mockImplementation(async()=>n<9?response(kind,calls(1,n++)):response(kind,[],"nine reads done"));
  expect((await run({maxActionSteps:9,maxToolCalls:12})).text).toBe("nine reads done");expect(m.execute).toHaveBeenCalledTimes(9);expect(m.fetch).toHaveBeenCalledTimes(10);
 });
 it("does not charge text-only progress nudges as action-bearing steps",async()=>{
  m.fetch.mockResolvedValueOnce(response(kind,[],"Working on it.")).mockResolvedValueOnce(response(kind,[{name:"catalog__read",args:{n:0,url:"http://fixture.invalid/item"}}])).mockResolvedValueOnce(response(kind,[],"read done"));
  const result=await new Provider({...cfg,toolBudget:{maxActionSteps:1}}).chat({messages:[{role:"user",content:"Read http://fixture.invalid/item"}],signal:new AbortController().signal});
  expect(result.text).toBe("read done");expect(m.execute).toHaveBeenCalledTimes(1);expect(m.fetch).toHaveBeenCalledTimes(3);
 });
 it("uses the actual SSE parser when a server ignores non-stream mode, without replaying tools",async()=>{
  let jsonParser:any;
  m.fetch.mockResolvedValueOnce(response(kind,calls(1))).mockResolvedValueOnce(new Response("stream not supported",{status:501})).mockImplementationOnce(async(url,req)=>{
   if(kind==="gemini")expect(url).toContain(":generateContent?");else expect(JSON.parse(req.body).stream).toBe(false);
   const res=response(kind,[],"Частичный ответ без новых действий.");jsonParser=vi.spyOn(res,"json");return res;
  });
  expect((await run({maxActionSteps:1})).text).toBe("Частичный ответ без новых действий.");expect(jsonParser).not.toHaveBeenCalled();expect(m.execute).toHaveBeenCalledTimes(1);expect(m.fetch).toHaveBeenCalledTimes(3);
 });
 it("keeps ordinary JSON tool calls and final text on stream-disabled fallback",async()=>{
  m.fetch.mockResolvedValueOnce(new Response("no stream",{status:501})).mockResolvedValueOnce(response(kind,calls(1),"",true)).mockResolvedValueOnce(response(kind,[],"JSON done",true));
  expect((await run({maxActionSteps:1})).text).toBe("JSON done");expect(m.execute).toHaveBeenCalledTimes(1);expect(m.fetch).toHaveBeenCalledTimes(3);
 });
 it("applies the configured provider retry cap without reopening actions or reporting an execution error",async()=>{
  (globalThis as any).__companion_host__={reply:{get:()=>({toolName:"fixture_reply",schema:{type:"object",properties:{text:{type:"string"}}}})}};
  m.fetch.mockResolvedValueOnce(response(kind,calls(1))).mockResolvedValue(new Response("unsupported stream/shape",{status:400}));
  const result=await run({maxActionSteps:1,maxProviderRetries:1});expect(result.text).toContain("Provider retry limit reached");expect(m.execute).toHaveBeenCalledTimes(1);expect(m.fetch).toHaveBeenCalledTimes(3);
 });
 it("routes graceful exhaustion to onDone rather than the router error bubble",async()=>{
  m.fetch.mockImplementation(()=>response(kind,calls(1)));const onDone=vi.fn(),onError=vi.fn();
  await new RouterClient(kind as keyof typeof constructors,cfg.url,"",cfg.model,undefined,{maxActionSteps:1}).chat(messages,{onToken:vi.fn(),onData:vi.fn(),onDone,onError});
  expect(onDone).toHaveBeenCalledOnce();expect(onError).not.toHaveBeenCalled();expect(m.execute).toHaveBeenCalledTimes(1);
 });
 it("preserves actual execution errors and never replays their invocation",async()=>{
  m.fetch.mockResolvedValueOnce(response(kind,calls(1)));m.execute.mockRejectedValueOnce(Error("fixture execution failed"));
  await expect(run()).rejects.toThrow("fixture execution failed");expect(m.execute).toHaveBeenCalledTimes(1);expect(m.fetch).toHaveBeenCalledTimes(1);
 });
 it("keeps upstream ask_user answers associated with the latest original goal",async()=>{
  const handler=vi.fn(async()=>"chosen item");setAskUserHandler(handler);
  try{
   m.fetch.mockResolvedValueOnce(response(kind,[{name:"builtin__ask_user",args:{question:"Which item?"}}])).mockResolvedValueOnce(response(kind,calls(1))).mockImplementationOnce(async(_url,req)=>{
    expect(req.body).toContain("chosen item");expect(req.body).toContain("Original user goal");expect(req.body).toContain("Read the current item");return response(kind,[],"current item read");
   });
   const result=await new Provider({...cfg,toolBudget:{maxActionSteps:2}}).chat({messages:[{role:"user",content:"Read the old item"},{role:"assistant",content:"old answer"},{role:"user",content:"Read the current item"}],signal:new AbortController().signal});
   expect(result.text).toBe("current item read");expect(handler).toHaveBeenCalledOnce();expect(m.execute).toHaveBeenCalledOnce();
  }finally{clearAskUserHandler(handler)}
 });
 for(const json of [false,true])it(`plain completion follows actual response format (${json?"JSON":"SSE at non-stream endpoint"})`,async()=>{
  m.fetch.mockResolvedValueOnce(response(kind,[],"summary",json));expect(await new Provider(cfg).complete(messages,new AbortController().signal)).toBe("summary");expect(m.execute).not.toHaveBeenCalled();expect(m.fetch).toHaveBeenCalledOnce();
 });
 it("never JSON-decodes declared SSE with no readable body after transport fallback",async()=>{
  const json=vi.fn();m.fetch.mockResolvedValueOnce(new Response("no stream",{status:501})).mockResolvedValueOnce({ok:true,body:null,headers:new Headers({"content-type":"text/event-stream"}),json});
  await expect(run()).rejects.toThrow("SSE response body is not readable");expect(json).not.toHaveBeenCalled();expect(m.execute).not.toHaveBeenCalled();expect(m.fetch).toHaveBeenCalledTimes(2);
 });
 it("plain completion reports an unreadable SSE body without JSON decoding or retries",async()=>{
  const json=vi.fn();m.fetch.mockResolvedValueOnce({ok:true,body:null,headers:new Headers({"content-type":"text/event-stream"}),json});
  await expect(new Provider(cfg).complete(messages,new AbortController().signal)).rejects.toThrow("SSE response body is not readable");expect(json).not.toHaveBeenCalled();expect(m.fetch).toHaveBeenCalledOnce();
 });
 for(const contentType of ["text/plain; charset=utf-8","application/octet-stream",null,"text/event-stream-json"]){
  for(const disableStream of [false,true])it(`JSON remains JSON for ${contentType??"missing Content-Type"}, stream disabled=${disableStream}`,async()=>{
   if(disableStream)m.fetch.mockResolvedValueOnce(new Response("no stream",{status:501}));
   let n=0;m.fetch.mockImplementation(async(url,req)=>{
    if(disableStream){if(kind==="gemini")expect(url).toContain(":generateContent?");else expect(JSON.parse(req.body).stream).toBe(false)}
    const res=n++===0?response(kind,calls(1),"",true):response(kind,[],"JSON remains JSON",true);
    if(contentType===null)res.headers.delete("content-type");else res.headers.set("content-type",contentType);
    return res;
   });
   expect((await run({maxActionSteps:1})).text).toBe("JSON remains JSON");expect(m.execute).toHaveBeenCalledOnce();expect(m.fetch).toHaveBeenCalledTimes(disableStream?3:2);
  });
  it(`plain completion parses JSON for ${contentType??"missing Content-Type"}`,async()=>{
   const res=response(kind,[],"JSON summary",true);if(contentType===null)res.headers.delete("content-type");else res.headers.set("content-type",contentType);
   m.fetch.mockResolvedValueOnce(res);expect(await new Provider(cfg).complete(messages,new AbortController().signal)).toBe("JSON summary");expect(m.fetch).toHaveBeenCalledOnce();expect(m.execute).not.toHaveBeenCalled();
  });
 }
 for(const json of [false,true])it(`forwards real dispatcher phase and protocol progress (${json?"JSON":"SSE"})`,async()=>{
  const actual=await vi.importActual<typeof import("./tools")>("./tools");let release!:(text:string)=>void;
  const execute=vi.fn(()=>new Promise<string>(resolve=>{release=resolve}));
  (globalThis as any).__companion_host__={tools:{get:()=>new Map([["catalog__read",{name:"read",description:"fixture",execute}]])}};
  m.execute.mockImplementation(actual.execMcpCall);
  m.fetch.mockResolvedValueOnce(response(kind,calls(1),"",json)).mockImplementationOnce(async(_url,req)=>{
   expect(ordinary(JSON.parse(req.body))).toBeFalsy();return response(kind,[],"phase done",json);
  });
  const phases=vi.fn(),progress=vi.fn();const running=new Provider({...cfg,toolBudget:{maxActionSteps:1}}).chat({messages,signal:new AbortController().signal,onPhase:phases,onProgress:progress});
  await vi.waitFor(()=>expect(execute).toHaveBeenCalledOnce());expect(phases).toHaveBeenLastCalledWith("tool");expect(progress).toHaveBeenCalled();
  release("fixture result");expect((await running).text).toBe("phase done");expect(phases).toHaveBeenLastCalledWith("model");expect(m.execute).toHaveBeenCalledOnce();expect(m.fetch).toHaveBeenCalledTimes(2);
 });
 it("real Router/provider/ask_user permits a long human wait without a model timeout",async()=>{
  vi.useFakeTimers();let answer!:(text:string)=>void;const handler=vi.fn(()=>new Promise<string>(resolve=>{answer=resolve}));setAskUserHandler(handler);
  const c=new RouterClient(kind as keyof typeof constructors,cfg.url,"",cfg.model,undefined,{maxActionSteps:1});
  const h={onToken:vi.fn(),onData:vi.fn(),onDone:vi.fn(),onError:vi.fn(),onAbort:vi.fn()};
  try{
   m.fetch.mockResolvedValueOnce(response(kind,[{name:"builtin__ask_user",args:{question:"Which item?"}}])).mockResolvedValueOnce(response(kind,[],"answer received"));
   const running=c.chat(messages,h);await vi.waitFor(()=>expect(handler).toHaveBeenCalledOnce());await vi.advanceTimersByTimeAsync(240_000);
   expect(c.active).toBe(true);expect(h.onError).not.toHaveBeenCalled();answer("chosen item");await running;
   expect(h.onDone).toHaveBeenCalledWith("answer received");expect(h.onAbort).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
  }finally{c.cancel();clearAskUserHandler(handler);vi.useRealTimers()}
 });
 it("real human-wait cancellation is silent and cannot cause another provider request",async()=>{
  vi.useFakeTimers();let answer!:(text:string)=>void;const handler=vi.fn(()=>new Promise<string>(resolve=>{answer=resolve}));setAskUserHandler(handler);
  const c=new RouterClient(kind as keyof typeof constructors,cfg.url,"",cfg.model);const h={onToken:vi.fn(),onData:vi.fn(),onDone:vi.fn(),onError:vi.fn(),onAbort:vi.fn()};
  try{
   m.fetch.mockResolvedValueOnce(response(kind,[{name:"builtin__ask_user",args:{question:"Which item?"}}]));const running=c.chat(messages,h);
   await vi.waitFor(()=>expect(handler).toHaveBeenCalledOnce());c.cancel();await running;answer("late answer");await vi.advanceTimersByTimeAsync(1);
   expect(h.onAbort).toHaveBeenCalledWith({backendMayContinue:false});expect(h.onError).not.toHaveBeenCalled();expect(h.onDone).not.toHaveBeenCalled();expect(h.onToken).not.toHaveBeenCalled();expect(m.fetch).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
  }finally{c.cancel();clearAskUserHandler(handler);vi.useRealTimers()}
 });
 for(const key of ["maxActionSteps","maxToolCalls","maxProviderRetries"]as const)for(const value of [0,-1,1.2,NaN,Infinity,Number.MAX_SAFE_INTEGER+1,"2",null])it(`rejects invalid ${key}=${String(value)} before HTTP`,async()=>{
  await expect(run({[key]:value}as any)).rejects.toThrow("Invalid tool budget");expect(m.fetch).not.toHaveBeenCalled();expect(m.execute).not.toHaveBeenCalled();
 });
});
