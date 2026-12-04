import {expect,it} from "vitest";
import {DEFAULT_TOOL_BUDGET,resolveToolBudget,ToolLoopBudget,prepareToolBatch} from "./loop";
it("defaults remain finite 8/16/8 and snapshots cannot be extended by later config mutation",()=>{
 expect(resolveToolBudget()).toEqual({maxActionSteps:8,maxToolCalls:16,maxProviderRetries:8});expect(Object.isFrozen(DEFAULT_TOOL_BUDGET)).toBe(true);
 const config={maxActionSteps:2};const a=new ToolLoopBudget(config),b=new ToolLoopBudget({maxActionSteps:3});config.maxActionSteps=999;a.actionSteps=2;expect(a.terminal(0)).toBe(true);expect(b.terminal(0)).toBe(false);
});
for(const value of [null,[],"disabled",true,{maxToolCalls:undefined},{unknown:2},{toString:2}])it(`rejects malformed or unknown policy ${JSON.stringify(value)}`,()=>{expect(()=>resolveToolBudget(value as any)).toThrow(TypeError)});
it("preflight rejects the whole batch and leaves prior observations and caller batch unchanged",()=>{
 const previous=[{qualified:"fixture__read",args:{id:0},resultReceived:false}];const calls=[{qualified:"fixture__read",args:{id:1}},{qualified:"fixture__read",args:{id:2}}];const before=JSON.stringify([previous,calls]);
 const result=prepareToolBatch(calls,previous,new AbortController().signal,resolveToolBudget({maxToolCalls:2}));expect(result.calls).toEqual([]);expect(result.reason).toContain("entire batch");expect(JSON.stringify([previous,calls])).toBe(before);
 const state=new ToolLoopBudget();state.stop(result.reason!);expect(state.notice(previous)).toContain("receipt is not action success");expect(state.notice(previous)).toContain("0 returned results");expect(state.notice(previous)).toContain("not rolled back");
});
it("aborted preflight is cancellation, not graceful exhaustion",()=>{
 const ac=new AbortController();ac.abort();expect(()=>prepareToolBatch([],[],ac.signal,resolveToolBudget())).toThrow(expect.objectContaining({name:"AbortError"}));
});
