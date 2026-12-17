// Use the same TSX loader as OpenTUI's plugin host, with a fixture-only RPC client.
import "@opentui/solid/runtime-plugin-support"
import assert from "node:assert/strict"
import type { Plugin } from "@opencode/plugin/tui"
import { RGBA } from "@opentui/core"
import { createComputed, createRoot, createSignal } from "solid-js"
import { active, inventory } from "../src/parse.ts"

let reactive=false
createRoot(dispose=>{const [n,set]=createSignal(0);createComputed(()=>{if(n()===1)reactive=true});set(1);dispose()})
assert.ok(reactive,"Run with --conditions=browser; OpenTUI components require reactive Solid")

const {default:plugin} = await import("../src/tui.tsx")
const {testRender} = await import("@opentui/solid")
const slots: {append:string; render:Parameters<typeof testRender>[0]}[] = []
const now = Date.now()/1000, retry = now+7195
const accounts = inventory({files:[
  {auth_index:"0123456789abcdef",email:"fixture@example.invalid",provider:"claude",status:"error",unavailable:true,next_retry_after:retry},
  {auth_index:"0123456789abcde0",provider:"codex",status:"active"},
  {auth_index:"0123456789abcde1",provider:"claude",status:"active",quota:{observed_at:now-970,signals:{"anthropic-ratelimit-unified-5h-utilization":"0.35"}}},
]},now).accounts.map(a=>a.view)
accounts[0]!.windows = active("claude",{five_hour:{utilization:12},seven_day:{utilization:86.6}},now-130)
let calls = 0, aborted = false
const context = {
  location:{directory:"/fixture-remote-location"},
  renderer:{widthMethod:"unicode"},
  theme:{background:{base:RGBA.fromHex("#101010")},text:{base:"#ffffff",muted:"#777777",feedback:{
    success:{base:RGBA.fromHex("#00ff00")},warning:{base:RGBA.fromHex("#ffaa00")},error:{base:RGBA.fromHex("#ff0000")},
  }}},
  keymap:{layer:()=>{}},
  client:{rpc:()=>({snapshot:async (_:unknown,options:{location:{directory:string};signal:AbortSignal})=>{
    calls++
    assert.equal(options.location.directory,"/fixture-remote-location")
    options.signal.addEventListener("abort",()=>{aborted=true})
    return {accounts,observed:now,refreshing:false,error:null}
  }})},
  ui:{slot:(slot:typeof slots[number])=>slots.push(slot)},
} as unknown as Plugin.Context

const cleanup = await plugin.setup(context)
try {
  await Promise.resolve()
  assert.deepEqual(slots.map(s=>s.append),["sidebar.content","prompt.footer.status"])
  for (const [slot,width] of [[0,24],[0,80],[1,80]] as const) {
    const screen = await testRender(slots[slot]!.render,{width,height:24})
    try {
      await screen.renderOnce()
      const frame = screen.captureCharFrame()
      console.log(`${slots[slot]!.append} at ${width} columns\n${frame.trimEnd()}`)
      const text = frame.replace(/\s+/g," ").trim()
      if (slot === 1) {
        assert.match(text,/CPA Claude fi@ex · CLIProxy cooldown 2h 0m \(stale\?\)/)
        continue
      }
      assert.match(text,/CPA accounts/)
      assert.match(text,/5 hour ▒+ 88%/)
      assert.match(text,/7 day ▒+ 13%/)
      assert.match(text,/provider usage · 2m ago/)
      assert.match(text,/CLIProxy cooldown until .+ \(stale\?\)/)
      assert.match(text,/Codex #\w+ Awaiting quota update/)
      assert.match(text,/proxy headers · 16m ago/)
    } finally { await screen.dispose() }
  }
  assert.equal(calls,1)
} finally { await cleanup?.() }
assert.equal(aborted,true)
