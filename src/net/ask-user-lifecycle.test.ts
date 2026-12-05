import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setAskUserHandler, clearAskUserHandler, execAskUser, type AskUserHandler } from "./ask-user";
import { execMcpCall } from "./tools";
let handler:AskUserHandler;
beforeEach(()=>vi.useFakeTimers());
afterEach(()=>{clearAskUserHandler(handler);vi.useRealTimers();});
it("preserves a permitted long human wait and reports phases",async()=>{
 let answer:any;handler=()=>new Promise(r=>answer=r);setAskUserHandler(handler);const phases=vi.fn();
 const result=execMcpCall("builtin__ask_user",{question:"Which synthetic item?"},new AbortController().signal,phases);
 await vi.advanceTimersByTimeAsync(240_000);expect(phases.mock.calls.map(x=>x[0])).toEqual(["human"]);
 answer("cube-31");expect(await result).toContain("cube-31");expect(phases.mock.calls.map(x=>x[0])).toEqual(["human","model"]);expect(vi.getTimerCount()).toBe(0);
});
it("skip releases timers and does not fabricate an answer",async()=>{
 handler=async()=>"";setAskUserHandler(handler);expect(await execAskUser({question:"Which?"})).toContain("did not answer");expect(vi.getTimerCount()).toBe(0);
});
it("backstop releases the abort listener even when the handler never settles",async()=>{
 handler=()=>new Promise(()=>{});setAskUserHandler(handler);const ac=new AbortController();const remove=vi.spyOn(ac.signal,"removeEventListener");const run=execAskUser({question:"Which?"},ac.signal);
 await vi.advanceTimersByTimeAsync(300_000);expect(await run).toContain("did not answer");expect(remove).toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
});
it("operator cancel clears the backstop immediately and ignores a late answer",async()=>{
 let answer:any;handler=()=>new Promise(r=>answer=r);setAskUserHandler(handler);const ac=new AbortController();const run=execAskUser({question:"Which?"},ac.signal);ac.abort();expect(await run).toContain("did not answer");expect(vi.getTimerCount()).toBe(0);answer("late");await Promise.resolve();expect(vi.getTimerCount()).toBe(0);
});
it("synchronous handler failure also disposes the timers",async()=>{
 handler=()=>{throw Error("synthetic")};setAskUserHandler(handler);expect(await execAskUser({question:"Which?"})).toContain("did not answer");expect(vi.getTimerCount()).toBe(0);
});
