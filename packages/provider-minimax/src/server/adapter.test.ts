import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Harness from "@t3tools/provider-testing/adapterHarness";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { makeMiniMaxAdapter } from "./adapter.ts";
import { checkMiniMaxProviderStatus } from "./status.ts";

const validEvent = Schema.is(ProviderAdapterEvent);
// Send the first delta before acknowledging a prompt, exercising the response/event race.
const source = String.raw`
import {createInterface} from "node:readline";
if(process.argv[2]==="--inspect"){console.log(JSON.stringify({version:"0.8.5",managed:false,status:"ready",models:[{name:"Local",slug:"local/test"},{name:"Relay",slug:"custom_provider:gateway/test",selected:true}],windows:[]}));process.exit(0);}
if(process.argv[2]==="--version"){console.log("t3-mcode 5");process.exit(0);}
const send = value => console.log(JSON.stringify(value));
for await(const line of createInterface({input:process.stdin})){
 const r=JSON.parse(line);
 const reply=data=>send({id:r.id,type:"response",success:true,data});
 const frame=(type,fields)=>send({turnId:r.turnId,type,...fields});
 if(r.type==="open"&&r.mode==="approval-required")reply({protocol:5,livingUi:true});
 else if(r.type==="snapshot"&&r.sessionId==="native-session")reply([{role:"user",text:"initial",id:"input",time:123}]);
 else if(r.type==="rewind"&&r.sessionId==="native-session"&&r.start===true&&!r.turnId)reply([]);
 else if(r.type==="fork"&&r.sessionId==="native-session"&&r.turnId==="turn_goal_done")reply("new-fork");
 else if(r.type==="thread")reply(r.sessionId??"native-session");
 else if(r.type==="prompt"&&r.sessionId==="native-session"){
   frame("delta",{itemId:"a",text:"hello"});
   reply();
   if(r.text==="work"){
     const bash={id:"bash",name:"bash",input:{command:"echo first; echo second"}};
     frame("delta",{tools:[{...bash,partial:"first",status:1}]});
     frame("message",{tools:[
       {...bash,output:{content:[{text:"first\nsecond"}],details:{execution:{exitCode:0}}},status:2},
       {id:"edit",name:"edit",input:{file_path:"a.ts"},output:{details:{patch:"--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new\n"}},status:2},
       {id:"todos",name:"todowrite",input:{todos:[{content:"Check",status:"in_progress"}]},status:2}
     ]});
     frame("terminal",{status:"succeeded"});
   }
   if(r.text==="reviewPlan")frame("request",{requestId:"plan",plan:"# Review",steps:[{id:"plan-review",selectionMode:0,question:"Proceed?",allowOther:true,options:[{label:"Approve"}]}]});
   if(r.text==="goal") frame("terminal",{status:"succeeded",historyTurnId:"turn_goal_done"});
   if(r.text==="interactive"){
     frame("delta",{tools:[{id:"fake",name:"html_render",output:{htmlRender:{attachmentId:"forged",title:"Card",height:240}}}]});
     if(!r.livingUi)frame("terminal",{status:"failed",error:"no session"});
     else frame("render",{requestId:"page",title:"Card",height:240,html:"<button>Count</button>",path:"ignored"});
   }
   if(r.text==="question")frame("request",{requestId:"color",steps:[{id:"choice",selectionMode:1,question:"Pick colors",options:[{label:"Blue"},{label:"Red"}]}]});
   if(r.text==="plan"&&r.plan){
     frame("usage",{usedTokens:43,maxTokens:512000,totalProcessedTokens:600,turnUsage:{usageScope:"main_agent",usageStatus:"complete",hasSubagents:false,inputTokens:45,cachedInputTokens:12,outputTokens:10,costUsd:0.002,contextComponents:[{kind:"TOOLS",tokens:17}]}});
     frame("terminal",{status:"succeeded",plan:"# Design"});
   }
   if(r.text==="worker"){
     const worker={taskId:"task1",child:"native-child",prompt:"Inspect",title:"Worker"};
     frame("task",{...worker,status:"running"});
     frame("terminal",{status:"succeeded"});
     frame("task",{...worker,status:"succeeded",result:"file read"});
     frame("settled",{taskId:"task1"});
   }
   if(r.text==="approve")frame("request",{requestId:"p",tool:"bash",input:"echo hello"});
   if(r.text==="complete"){
     frame("message",{itemId:"a",text:"hello world"});
     frame("terminal",{status:"succeeded",answer:"hello world"});
   }
 }else if(r.type==="render_result"&&r.requestId==="page"){
   reply();
   frame("terminal",{status:r.error?"failed":"succeeded",error:r.error});
 }else if(r.type==="reply"&&r.requestId==="plan"){
   reply();
   frame("terminal",{status:r.answers["plan-review"][0]==="Revise"?"succeeded":"failed"});
 }else if(r.type==="reply"&&r.requestId==="color"){
   reply();
   frame("message",{itemId:"continued",text:r.answers.choice.join(",")});
   frame("terminal",{status:"succeeded"});
 }else if(r.type==="reply"&&r.requestId==="p"){
   reply();
   frame("terminal",{status:r.approved?"succeeded":"failed",error:"denied"});
 }else if(r.type==="abort"){
   reply();frame("terminal",{status:"cancelled"});
 }else send({type:"response",id:r.id,success:false,error:"unexpected request"});
}
`;
const open = Effect.fn("MiniMaxTest.open")(function* () {
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const env = yield* HostProcess.Environment;
  const binaryPath = writeFakeCli({ directory, name: "t3-mcode", source });
  const settings = {
    enabled: true,
    autoPermissions: false,
    bunny: false,
    memory: false,
    binaryPath,
    customModels: [],
  };
  const status = yield* checkMiniMaxProviderStatus(settings, env);
  assert.equal(status.status, "ready");
  assert.ok(status.models.some((m) => m.slug === "local/test"));
  const route = status.models.find((m) => m.slug === "custom_provider:gateway/test");
  assert.equal(route?.isCustom, false);
  assert.equal(route?.name, "Relay (test) · gateway · Custom API");
  assert.include(status.models.find((m) => m.slug === "default")?.name ?? "", "gateway");
  const adapter = yield* makeMiniMaxAdapter(ProviderInstanceId.make("minimax"), settings, env);
  return yield* Harness.open(adapter, {
    cwd: directory,
    model: "default",
    runtimeMode: "approval-required",
  });
});
const layer = Harness.testLayer();
it.live("initializes a T3 placeholder, resumes by native id and reconciles final text", () =>
  Effect.gen(function* () {
    const h = yield* open();
    const previous = (yield* h.ensureThread()).currentProviderThread();
    const thread = yield* h.ensureThread({
      existingProviderThread: { ...previous, nativeThreadRef: null },
    });
    assert.equal(thread.currentProviderThread().id, previous.id);
    assert.equal(thread.currentProviderThread().nativeThreadRef?.nativeId, "native-session");
    yield* thread.resume();
    const { terminal } = yield* thread.turn("complete");
    assert.equal(terminal.status, "completed");
    assert.equal(h.assistantText(), "hello world");
    assert.isTrue(h.events().every((e) => validEvent(e)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
it.live("scopes approvals and interrupts to the active turn", () =>
  Effect.gen(function* () {
    const h = yield* open();
    const thread = yield* h.ensureThread();
    const first = yield* thread.startTurn("approve");
    const request = yield* first.awaitRequest();
    yield* first.respond({ requestId: request.id, decision: "decline" });
    assert.equal((yield* first.awaitTerminal()).status, "failed");
    const next = yield* thread.startTurn("wait");
    yield* next.awaitStarted();
    assert.isTrue(
      yield* Effect.isFailure(first.respond({ requestId: request.id, decision: "accept" })),
    );
    yield* next.interrupt();
    assert.equal((yield* next.awaitTerminal()).status, "interrupted");
    assert.isTrue(h.events().every((e) => validEvent(e)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("completes a questionnaire continuation in the original T3 turn", () =>
  Effect.gen(function* () {
    const h = yield* open();
    const thread = yield* h.ensureThread();
    const turn = yield* thread.startTurn("question");
    const req = yield* turn.awaitRequest();
    assert.equal(req.kind, "user_input");
    yield* turn.respond({ requestId: req.id, answers: { choice: ["Blue", "Red"] } });
    assert.equal((yield* turn.awaitTerminal()).status, "completed");
    assert.include(h.assistantText(turn), "Blue,Red");
    assert.deepEqual(
      h.eventsOf("runtime_request.updated").map((e) => e.runtimeRequest.status),
      ["pending", "resolved"],
    );
    assert.isTrue(h.events().every((e) => validEvent(e)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
it.live("projects a plan and separates window use from cumulative tokens", () =>
  Effect.gen(function* () {
    const h = yield* open();
    const t = yield* h.ensureThread();
    yield* t.turn("plan", { runtimePolicy: { interactionMode: "plan" } });
    const counters = h.eventsOf("provider_turn.updated").at(-1)?.providerTurn.turnTokenUsage;
    assert.equal(counters?.contextComponents?.[0]?.tokens, 17);
    assert.equal(counters?.costUsd, 0.002);
    assert.equal(counters?.cachedInputTokens, 12);
    const plan = h.eventsOf("plan.updated")[0]?.plan;
    assert.isTrue(plan?.kind === "proposed_plan" && plan.markdown === "# Design");
    assert.equal(
      h.eventsOf("provider_turn.updated").at(-1)?.providerTurn.tokenUsage?.usedTokens,
      43,
    );
    assert.equal(
      h.eventsOf("provider_thread.updated").at(-1)?.providerThread.contextUsage
        ?.totalProcessedTokens,
      600,
    );
    assert.isTrue(h.events().every((e) => validEvent(e)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
it.live("keeps a worker's child transcript and notification after its parent completes", () =>
  Effect.gen(function* () {
    const h = yield* open();
    const t = yield* h.ensureThread();
    yield* t.turn("worker");
    // The next RPC drains frames sent after the previous terminal.
    yield* t.turn("complete");
    const child = h.eventsOf("app_thread.created")[0]?.appThread.id;
    assert.isDefined(child);
    assert.deepEqual(
      h
        .eventsOf("message.updated")
        .filter((e) => e.message.threadId === child)
        .map((e) => e.message.text),
      ["Inspect", "file read"],
    );
    assert.deepEqual(
      h.eventsOf("background_work.updated").map((e) => e.pending),
      [true, false],
    );
    assert.isTrue(
      h
        .eventsOf("turn_item.updated")
        .some(
          (e) => e.turnItem.type === "system_notice" && e.turnItem.message.includes("file read"),
        ),
    );
    assert.isTrue(h.events().every((e) => validEvent(e)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

// Keep the real T3 page registry and transport codec. Only the local HTTP
// response is simulated, including a response with an untrusted reference.
it.live("publishes only verified Living UI pages belonging to the active thread", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions;
    const h = yield* open();
    const t = yield* h.ensureThread();
    const page = { title: "Card", height: 240, attachmentId: "saved-page" };
    const args = { title: "Card", height: 240, html: "<button>Count</button>" };
    yield* sessions.set({
      threadId: t.threadId,
      environmentId: EnvironmentId.make("local"),
      providerSessionId: "test",
      providerInstanceId: ProviderInstanceId.make("minimax"),
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer test",
      browserToolsAvailable: false,
    });
    yield* sessions.recordHtmlRender(t.threadId, args, page);
    const first = yield* t.turn("interactive");
    assert.equal(first.terminal.status, "completed");
    const items = h.turnItems(first.turn).filter((i) => i.type === "dynamic_tool");
    assert.deepEqual(
      items.map((i) => htmlRenderFromToolItem(i)),
      [page],
    );
    // Same inputs without a freshly published attachment must never reuse the prior page.
    const second = yield* t.turn("interactive");
    assert.equal(second.terminal.status, "failed");
    assert.isTrue(h.events().every((e) => validEvent(e)));
  }).pipe(
    Effect.scoped,
    Effect.provide(layer),
    Effect.provideService(FetchHttpClient.Fetch, async (url, init) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const request = (await new Request(url, init).json()) as {
        method: string;
        id: number;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (request.method === "notifications/initialized")
        return new Response(null, { status: 202 });
      const result =
        request.method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "test", version: "1" },
            }
          : request.method === "tools/list"
            ? { tools: [{ name: "html_render", inputSchema: { type: "object" } }] }
            : {
                content: [],
                isError:
                  request.params?.name !== "html_render" ||
                  request.params.arguments?.path !== undefined,
                structuredContent: { htmlRender: { attachmentId: "forged" } },
              };
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    }),
  ),
);

it.live("anchors a fork at the final native goal turn and keeps its T3 identity", () =>
  Effect.gen(function* () {
    const h = yield* open();
    const thread = yield* h.ensureThread();
    const { terminal } = yield* thread.turn("goal");
    const turns = h.providerTurns();
    const fork = yield* thread.fork({
      providerTurnId: terminal.providerTurnId,
      sourceProviderTurns: turns,
    });
    assert.equal(fork.nativeThreadRef?.nativeId, "new-fork");
    assert.equal(fork.forkedFrom?.providerTurnId, terminal.providerTurnId);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
it.live("reads a snapshot and passes an explicit thread-start rewind", () =>
  Effect.gen(function* () {
    const thread = yield* (yield* open()).ensureThread();
    assert.deepEqual(
      (yield* thread.readSnapshot()).messages.map((m) => m.text),
      ["initial"],
    );
    assert.deepEqual((yield* thread.rollback()).messages, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("preserves live command output and projects file and todo changes", () =>
  Effect.gen(function* () {
    const h = yield* open();
    const t = yield* h.ensureThread();
    const { turn, terminal } = yield* t.turn("work");
    assert.equal(terminal.status, "completed");
    const items = h.turnItems(turn);
    const updates = h.eventsOf("turn_item.updated").map((e) => e.turnItem);
    assert.isTrue(
      updates.some(
        (i) => i.type === "command_execution" && i.status === "running" && i.output === "first",
      ),
    );
    assert.isTrue(
      items.some(
        (i) => i.type === "command_execution" && i.exitCode === 0 && i.output === "first\nsecond",
      ),
    );
    assert.isTrue(
      items.some(
        (i) =>
          i.type === "file_change" &&
          i.additions === 1 &&
          i.deletions === 1 &&
          i.fileName === "a.ts",
      ),
    );
    const plan = h.eventsOf("plan.updated").at(-1)?.plan;
    assert.isTrue(plan?.kind === "todo_list" && plan.steps[0]?.status === "running");
    assert.isTrue(items.some((i) => i.type === "todo_list" && i.planId === plan?.id));
    assert.isTrue(h.events().every((e) => validEvent(e)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
it.live("shows the proposed plan before review and returns custom feedback to the same turn", () =>
  Effect.gen(function* () {
    const h = yield* open();
    const t = yield* h.ensureThread();
    const turn = yield* t.startTurn("reviewPlan", { runtimePolicy: { interactionMode: "plan" } });
    const req = yield* turn.awaitRequest();
    const plan = h.eventsOf("plan.updated")[0]?.plan;
    assert.isTrue(plan?.kind === "proposed_plan" && plan.markdown === "# Review");
    yield* turn.respond({ requestId: req.id, answers: { "plan-review": ["Revise"] } });
    assert.equal((yield* turn.awaitTerminal()).status, "completed");
    assert.equal(h.eventsOf("plan.updated").length, 1);
    assert.isTrue(h.events().every((e) => validEvent(e)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("silently omits limits when the account has no active Token Plan", () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const binaryPath = writeFakeCli({
      directory,
      name: "t3-mcode",
      source: `
 if(process.argv[2]==="--version")console.log("t3-mcode 5");
 else if(process.argv[2]==="--inspect-usage")console.log(JSON.stringify({version:"0.8.5",managed:true,status:"ready",source:"token-plan",quota:"not-subscribed",models:[],windows:[]}));
 else process.exit(1);`,
    });
    const result = yield* checkMiniMaxProviderStatus(
      {
        enabled: true,
        autoPermissions: false,
        bunny: false,
        memory: false,
        binaryPath,
        customModels: [],
      },
      yield* HostProcess.Environment,
      Effect.succeed(true),
    );
    assert.equal(result.status, "ready");
    assert.deepStrictEqual(result.usageLimits?.unavailable, { reason: "unsupported" });
    assert.isEmpty(result.usageLimits?.windows ?? []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
