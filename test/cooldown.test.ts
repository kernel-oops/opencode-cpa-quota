import { afterEach, expect, setSystemTime, test } from "bun:test"
import { accountWarnings, compact, usageSources, visibleWindows } from "../src/display.ts"
import { active, inventory } from "../src/parse.ts"
import { options, shared } from "../src/server.ts"

const now = 1_800_000_000
const ready = { auth_index: "0123456789abcdef", email:"fixture@example.invalid", created_at:"2026-01-01T00:00:00Z", provider: "claude", status: "active", disabled: false, unavailable: false, cooldowns: [] }
const cooling = { ...ready, status: "error", unavailable: true, next_retry_after: now+7200 }
const usage = { five_hour: { utilization: 12 }, seven_day: { utilization: 86.6 } }
const account = () => ({ ...inventory({files:[cooling]},now).accounts[0]!.view, windows: active("claude",usage,now-120) })

test("the proxy deadline and provider observation are distinct in the panel and footer", () => {
  const a = account()
  expect(accountWarnings(a,now)[0]).toMatch(/^CLIProxy cooldown until .+ \(stale\?\)$/)
  expect(compact({accounts:[a],observed:now,refreshing:false,error:null},now)).toContain("CLIProxy cooldown 2h 0m (stale?)")
  expect(usageSources(a.windows,now)).toEqual(["provider usage · 2m ago"])
  a.windows[1] = { ...a.windows[1]!, source:"passive", observed:now-960 }
  expect(usageSources(visibleWindows(a,now),now)).toEqual(["5 hour: provider usage · 2m ago","7 day: proxy headers · 16m ago"])
  expect(usageSources(a.windows.slice(1),now)).toEqual(["proxy headers · 16m ago"])
  expect(accountWarnings(a,now)).toContain("Last known quota · 16m old")
})

test("no stale-cooldown hint for incomplete, expired, mixed, exhausted, old or failed reads", () => {
  const a = account(), [first,second] = a.windows
  for (const windows of [[], [first!], ...[
    {reset:now}, {source:"passive" as const}, {used:100}, {observed:now-121},
  ].map(change => [first!,{...second!,...change}]), active("claude",usage,now-600)]) {
    expect(accountWarnings({...a,windows},now).join()).not.toContain("stale?")
  }
  expect(accountWarnings(a,now,true).join()).not.toContain("stale?")
  expect(accountWarnings({...a,activeError:"failed"},now).join()).not.toContain("stale?")
  expect(accountWarnings({...a,status:"disabled"},now)).toEqual(["Disabled"])
  expect(usageSources([],now)).toEqual([])
})

const symbol = Symbol.for("opencode-cpa-quota/server-state")
const globals = globalThis as typeof globalThis & { [symbol]?: { flight?: Promise<void> } }
const originalFetch = globalThis.fetch
afterEach(async () => {
  await globals[symbol]?.flight
  delete globals[symbol]
  globalThis.fetch = originalFetch
  setSystemTime()
})
const origin = "https://fixture.invalid"
function fixture(files: () => unknown, result = () => ({status_code:200, body:JSON.stringify(usage)})) {
  const calls: string[] = []
  const requests: string[] = []
  globalThis.fetch = (async (url,init) => {
    requests.push(`${init?.method} ${url}`)
    if (String(url).endsWith("/auth-files")) return Response.json({files:files()})
    const body = JSON.parse(String(init?.body))
    calls.push(body.auth_index)
    requests.push(`${body.method} ${body.url}`)
    return Response.json(result())
  }) as typeof fetch
  const config = options({url:origin},{CLIPROXY_MANAGEMENT_KEY:"fixture"})
  const owner = shared(config)
  async function read(minutes: number) {
    setSystemTime((now+minutes*60)*1000)
    owner.snapshot()
    shared(config).snapshot()
    await globals[symbol]?.flight
    return owner.snapshot()
  }
  return {calls,requests,read}
}
test("a stale hint and an early cooldown clearance only update the display", async () => {
  let cleared = false
  const {requests,read} = fixture(()=>[cleared ? ready : cooling])
  const snapshot = await read(0)
  expect(compact(snapshot,now)).toContain("(stale?)")
  const payload = JSON.stringify(snapshot)
  for (const field of [ready.auth_index,ready.email,ready.created_at,"identity","refreshed"]) expect(payload).not.toContain(field)
  cleared = true
  expect((await read(1)).accounts[0]!.cooling).toBe(false)
  expect(requests).toEqual([
    `GET ${origin}/v0/management/auth-files`,
    `POST ${origin}/v0/management/api-call`,
    "GET https://api.anthropic.com/api/oauth/usage",
    `GET ${origin}/v0/management/auth-files`,
  ])
})
test("cooling accounts share the four-read batch and five-minute budget, skipping disabled accounts",async () => {
  const rows = Array.from({length:5},(_,i)=>({...cooling,auth_index:String(i).padStart(16,"0")}))
  const {calls,read} = fixture(()=>[{...cooling,disabled:true},...rows])
  expect((await read(0)).accounts[1]!.windows).toHaveLength(2)
  expect(calls).toHaveLength(4)
  await read(1)
  await read(4)
  expect(calls).toEqual(rows.map(r=>r.auth_index))
  await read(5)
  expect(calls).toHaveLength(9)
})
test("status churn does not bypass provider Retry-After, and a failed read retains the original age",async () => {
  let cleared = false, limited = false
  const {calls,read} = fixture(()=>[cleared ? ready : cooling],()=> limited
    ? {status_code:429,header:{"Retry-After":"1200"},body:""}
    : {status_code:200,body:JSON.stringify(usage)})
  await read(0)
  limited = true
  expect((await read(5)).accounts[0]!.activeError).toBe("rate-limited")
  cleared = true
  expect((await read(6)).accounts[0]!.windows[0]!.observed).toBe(now)
  await read(24)
  expect(calls).toHaveLength(2)
  await read(25)
  expect(calls).toHaveLength(3)
})
for (const change of [{email:"fiction@example.invalid"},{created_at:"2026-01-02T00:00:00Z"}]) {
  test(`replacement (${Object.keys(change)[0]}) inherits the index deadline, not quota or errors`,async () => {
    let row: unknown = cooling, limited = false
    const {calls,read} = fixture(()=>[row],()=>limited
      ? {status_code:429,header:{"Retry-After":"1200"},body:""}
      : {status_code:200,body:JSON.stringify(usage)})
    await read(0)
    limited = true
    const old = (await read(5)).accounts[0]!
    expect(old.activeError).toBe("rate-limited")
    expect(old.windows).toHaveLength(2)
    row = {...cooling,...change}
    const replacement = (await read(6)).accounts[0]!
    expect(replacement.windows).toEqual([])
    expect(replacement.activeError).toBeNull()
    await read(24)
    expect(calls).toHaveLength(2)
    await read(25)
    expect(calls).toHaveLength(3)
  })
}
test("a disappearing index retains its minimum interval and Retry-After without retaining the display",async () => {
  let rows = [cooling], limited = false
  const {calls,read} = fixture(()=>rows,()=>limited
    ? {status_code:429,header:{"Retry-After":"1800"},body:""}
    : {status_code:200,body:JSON.stringify(usage)})
  await read(0)
  rows = []
  await read(1)
  rows = [cooling]
  expect((await read(2)).accounts[0]!.windows).toEqual([])
  expect(calls).toHaveLength(1)
  limited = true
  await read(5)
  rows = []
  await read(6)
  await read(7)
  rows = [{...cooling,email:"replacement@example.invalid"}]
  await read(34)
  expect(calls).toHaveLength(2)
  await read(35)
  expect(calls).toHaveLength(3)
})
for (const status_code of [401,403]) test(`${status_code} ignores refreshes during the request and at failure completion`,async () => {
  let row: unknown = ready
  const {calls,read} = fixture(()=>[row],()=>{
    setSystemTime(Date.now()+10_000)
    return {status_code,body:""}
  })
  await read(0)
  row = {...ready,last_refresh:now+5}
  await read(5)
  row = {...ready,last_refresh:now+10}
  await read(6)
  expect(calls).toHaveLength(1)
  row = {...ready,last_refresh:now+11}
  await read(7)
  expect(calls).toHaveLength(2)
})
for (const status_code of [401,403]) test(`${status_code} survives status churn until a verified refresh or the hour`,async () => {
  let row: unknown = cooling
  const {calls,read} = fixture(()=>[row],()=>({status_code,body:""}))
  await read(0)
  row = {...ready,modified:"changed",last_refresh:now-1}
  await read(1)
  row = {...cooling,last_refresh:now+86400}
  await read(6)
  row = ready
  await read(59)
  expect(calls).toHaveLength(1)
  await read(60)
  expect(calls).toHaveLength(2)
  row = {...ready,last_refresh:now+61*60}
  await read(61)
  await read(64)
  expect(calls).toHaveLength(2)
  await read(65)
  expect(calls).toHaveLength(3)
})
