import { expect, test } from "bun:test"
import { emailLabel, inventory } from "../src/parse.ts"
import { compact } from "../src/display.ts"

const file = (auth_index: string, email: unknown, provider = "claude") => ({ auth_index, email, provider, status: "active" })
const labels = (files: unknown[]) => inventory({ files }, 1_800_000_000).accounts.map(a => a.view.label)

test("email label: normal, malformed and missing", () => {
  expect(emailLabel("fixture@example.invalid")).toBe("fi@ex")
  expect(emailLabel("Admin@Bigcorp.example")).toBe("ad@bi")
  expect(emailLabel("j.smith@x.invalid")).toBe("js@xi")
  for (const bad of [undefined, 42, "", "no-at-sign", "a@b@c", "a b@c.d", "@x.com", "x@", "..@--", "é@ü", "x".repeat(250) + "@a.bc"]) expect(emailLabel(bad)).toBeUndefined()
})

test("a short address never becomes its own label, even in a different case", () => {
  for (const email of ["ab@cd", "Ab@CD", "A@b", "a@BC", "AB@c"]) {
    expect(emailLabel(email)).toBeUndefined()
    const view = inventory({ files:[file("0000000000000001",email)] },1_800_000_000).accounts[0]!.view
    expect(view.label).toBe(`#${view.id}`)
    expect(JSON.stringify(view).toLowerCase()).not.toContain(email.toLowerCase())
  }
  expect(emailLabel("Ab@Cde")).toBe("ab@cd")
})

test("labels replace #id, fall back to it and disambiguate clashes per provider", () => {
  const [a, b, c, d, e] = labels([
    file("0000000000000001", "fixture@example.invalid"),
    file("0000000000000002", "admin@bigcorp.example"),
    file("0000000000000003", "admin@bigcorp.example", "codex"),
    file("0000000000000004", "adam@bigcorp.example"),
    file("0000000000000005", "<script>"),
  ])
  expect(a).toBe("fi@ex")
  expect(c).toBe("ad@bi") // same label, different provider: no suffix
  expect(b).toMatch(/^ad@bi·[0-9a-f]+$/)
  expect(d).toMatch(/^ad@bi·[0-9a-f]+$/)
  expect(b).not.toBe(d)
  expect(e).toMatch(/^#[0-9a-f]{4,}$/)
  const accounts = inventory({ files: [file("0000000000000001", "fixture@example.invalid")] }, 1_800_000_000).accounts.map(a => a.view)
  expect(compact({ accounts: [{ ...accounts[0]!, status: "disabled" }], refreshing: false, observed: null, error: null }, 1_800_000_000)).toBe("CPA Claude fi@ex · Disabled")
})

test("identity and credential refresh are independent of status and update ticks", () => {
  const parse = (extra: object) => inventory({ files: [{ ...file("0000000000000001", "a@example.invalid"), last_refresh: "2026-01-01T00:00:00Z", ...extra }] }, 1_800_000_000).accounts[0]!
  const base = parse({ updated_at:"t1" })
  const changed = parse({status:"error",unavailable:true,updated_at:"t2"})
  expect(changed.identity).toBe(base.identity)
  expect(changed.refreshed).toBe(base.refreshed)
  expect(parse({last_refresh:"2026-01-02T00:00:00Z"}).refreshed).not.toBe(base.refreshed)
  expect(parse({email:"b@example.invalid"}).identity).not.toBe(base.identity)
  expect(parse({status:["active"]}).view.status).toBe("unknown")
})
