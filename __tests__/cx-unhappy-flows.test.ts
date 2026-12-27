import { test } from "node:test"
import assert from "node:assert/strict"
import { parseCallbackPhrase, clampToCallingDay, describeIst } from "../lib/callback-time"
import { readCallSignals } from "../lib/call-signals"
import { classifyEnding, decideNextStep, nextAutoCall } from "../lib/call-next-step"
import { decideCallable, hasUsableName, isDialableNumber, type CallableInput } from "../lib/callable"
import { cxEnabled, cxBucket } from "../lib/cx-flags"
import { isWithinSystemCallingHours } from "../lib/call-gate-policy"

// Saturday 26 Dec 2026, 3:00 pm IST
const NOW = new Date("2026-12-26T09:30:00Z")
const at = (s: string) => new Date(`${s}+05:30`).toISOString()

const PHRASES: Array<[string, string]> = [
  ["call me after half an hour", "2026-12-26T15:30:00"],
  ["aadhe ghante baad call karna", "2026-12-26T15:30:00"],
  ["आधे घंटे बाद कॉल करना", "2026-12-26T15:30:00"],
  ["after 2 hours", "2026-12-26T17:00:00"],
  ["do ghante baad", "2026-12-26T17:00:00"],
  ["call me in 20 minutes", "2026-12-26T15:20:00"],
  ["6 baje", "2026-12-26T18:00:00"],
  ["शाम 6 बजे", "2026-12-26T18:00:00"],
  ["shaam ko saat baje", "2026-12-26T19:00:00"],
  ["at 5:30 pm", "2026-12-26T17:30:00"],
  ["after six oclock", "2026-12-26T18:00:00"],
  ["After six", "2026-12-26T18:00:00"],
  ["around five", "2026-12-26T17:00:00"],
  ["tomorrow after eleven", "2026-12-27T11:00:00"],
  ["tomorrow evening", "2026-12-27T18:00:00"],
  ["kal subah", "2026-12-27T10:00:00"],
  ["कल सुबह 11 बजे", "2026-12-27T11:00:00"],
  ["tomorrow", "2026-12-27T11:00:00"],
  ["parso dopahar", "2026-12-28T14:00:00"],
  ["on monday at 4", "2026-12-28T16:00:00"],
  // 11 o'clock has passed and 11 pm is outside the window: next morning.
  ["11 baje", "2026-12-27T11:00:00"],
]
test("callback phrases, English, Hinglish and Hindi, become an IST time", () => {
  for (const [phrase, want] of PHRASES) assert.equal(parseCallbackPhrase(phrase, NOW)?.toISOString(), at(want), phrase)
})
test("a phrase with no time returns null, so we ask instead of guessing", () => {
  for (const p of ["call me later", "baad mein", "I am busy", "", "ek baar aur", "after two days", "after work", "I have 5 years experience"]) assert.equal(parseCallbackPhrase(p, NOW), null, p)
})
test("a promised time never lands at night", () => {
  assert.equal(parseCallbackPhrase("at 10 pm", NOW)?.toISOString(), at("2026-12-27T10:00:00"))
  assert.equal(parseCallbackPhrase("after 1 hour", new Date("2026-12-26T15:00:00Z"))?.toISOString(), at("2026-12-27T10:00:00"))
  for (let h = 0; h < 48; h++) assert.ok(isWithinSystemCallingHours(clampToCallingDay(new Date(NOW.getTime() + h * 3600_000))))
  assert.equal(describeIst(new Date("2026-12-26T12:30:00Z"), NOW), "today, 6:00 pm")
  assert.equal(describeIst(new Date("2026-12-27T05:30:00Z"), NOW), "tomorrow, 11:00 am")
})

const HI = "assistant: Hi Ravi, Ayush from Truckinzy here, about your Fleet Manager application. Good time to talk?"
const call = (...user: string[]) => [HI, ...user.flatMap((u) => [`user: ${u}`, "assistant: Okay."])].join("\n")
const outcome = (transcript: string, classification = "not_screened", durationSec = 30, callsPlaced = 1, now = NOW) => {
  const signals = readCallSignals({ transcript })
  const ending = classifyEnding({ classification, durationSec, signals })
  return { signals, ...decideNextStep({ ending, signals, callsPlaced, now }) }
}

test("'do not call again' stops everything, in both languages", () => {
  for (const u of ["Not interested, do not call again", "please don't call me", "stop calling me", "dobara call mat karna", "मुझे दोबारा कॉल मत करना", "remove my number"]) {
    const r = outcome(call(u))
    assert.equal(r.ending, "opted_out", u)
    assert.equal(r.suppress, "opted_out")
    assert.equal(r.callAt, null)
  }
  assert.equal(outcome(call("yes", "I manage sixty trucks", "please don't call me again"), "screened", 300).ending, "opted_out")
})
test("'don't call now, call at 6' is a callback, never an opt-out", () => {
  for (const u of ["don't call me now, call me at 6 pm", "abhi call mat karo, shaam 6 baje call karna"]) {
    const r = outcome(call(u))
    assert.equal(r.ending, "callback", u)
    assert.equal(r.callAt?.toISOString(), at("2026-12-26T18:00:00"), u)
    assert.equal(r.message, "callback_saved")
  }
})
test("the time may come in the next answer", () => {
  const r = outcome(call("I am driving", "after 7 baje"))
  assert.equal(r.ending, "callback")
  assert.equal(r.callAt?.toISOString(), at("2026-12-26T19:00:00"))
})
test("callback without a time: offer slots and wait, never ring at a time they did not choose", () => {
  const r = outcome(call("I am busy call me later"))
  assert.equal(r.message, "pick_time")
  assert.equal(r.callAt, null)
  assert.equal(r.waitForReply, true)
})
test("a plain 'No' to the opener offers another time (18 Dec call)", () => {
  const r = outcome(call("No"))
  assert.equal(r.ending, "not_now")
  assert.equal(r.message, "pick_time")
})
test("wrong person: number blocked, HR asked for the right one", () => {
  for (const u of ["wrong number", "galat number hai", "I am his brother", "रॉन्ग नंबर"]) {
    const r = outcome(call(u))
    assert.equal(r.suppress, "wrong_person", u)
    assert.equal(r.handToHr, true)
  }
})
test("work stories are not requests", () => {
  const work = call("yes", "I manage dispatch", "sixty trucks daily", "vendors", "the driver gave a wrong number to the customer", "I told the team do the follow up tomorrow and call the client")
  const s = readCallSignals({ transcript: work })
  assert.equal(s.wrongPerson, false)
  assert.equal(s.optedOut, false)
  assert.equal(outcome(work, "screened", 300).ending, "screened")
})
test("voicemail, no answer and silent pick-ups are missed calls: message plus retry", () => {
  for (const [t, c] of [[HI, "voicemail"], ["", "retry"], [HI, "not_screened"]] as const) {
    const r = outcome(t, c, 12)
    assert.equal(r.ending, "missed")
    assert.equal(r.message, "missed")
    assert.ok(r.callAt)
    assert.equal(r.handToHr, false)
  }
})
test("cut off early: sorry message and one retry; after 3 minutes: HR, no timer", () => {
  assert.equal(outcome(call("yes", "I handle"), "interrupted", 50).message, "cut_off")
  const long = outcome(call("yes", "I handle sixty trucks"), "interrupted", 200)
  assert.equal(long.callAt, null)
  assert.equal(long.handToHr, true)
  assert.equal(long.message, "cut_off")
})
test("never tell someone the call was cut off when the agent said goodbye", () => {
  const t = call("yes", "I handle sixty trucks") + "\nassistant: Thank you for your time. Goodbye."
  const r = outcome(t, "incomplete", 240)
  assert.equal(r.ending, "finished_short")
  assert.equal(r.message, null)
})
test("retry ladder: 2h+, next day at another time of day, then stop", () => {
  assert.equal(nextAutoCall(1, NOW)?.toISOString(), at("2026-12-26T17:00:00"))
  assert.equal(nextAutoCall(2, NOW)?.toISOString(), at("2026-12-27T11:00:00"))
  assert.equal(nextAutoCall(2, new Date("2026-12-26T05:00:00Z"))?.toISOString(), at("2026-12-27T17:00:00"))
  assert.equal(nextAutoCall(3, NOW), null)
  // Every hour of the day, including midnight and month end.
  for (let h = 0; h < 24 * 8; h++) for (const n of [1, 2]) {
    const now = new Date(Date.parse("2026-12-25T18:30:00Z") + h * 3600_000)
    const next = nextAutoCall(n, now)!
    assert.ok(isWithinSystemCallingHours(next), next.toISOString())
    assert.ok(next.getTime() - now.getTime() >= 2 * 3600_000, "gap")
  }
  const last = outcome(HI, "voicemail", 10, 3)
  assert.equal(last.callAt, null)
  assert.equal(last.handToHr, true)
})
test("hello loops and early agent hang-ups are counted", () => {
  const s = readCallSignals({ transcript: call("Hello", "Hello?", "हेलो"), hangupBy: "Plivo", hangupReason: "end_call_tool" })
  assert.equal(s.helloTurns, 2)
  // The real 9 Dec call: ended by the agent after a single "Hello".
  assert.equal(readCallSignals({ transcript: call("Hello"), hangupBy: "Plivo", hangupReason: "end_call_tool" }).agentEndedEarly, true)
})

const base: CallableInput = { actor: "system", suppressed: null, jobStatus: "open", candidateName: "Ravi Kumar", phoneE164: "+919876543210", alreadyScreened: false }
test("assertCallable: one test per reason", () => {
  const why = (p: Partial<CallableInput>) => { const d = decideCallable({ ...base, ...p }); return d.ok ? "ok" : d.reason }
  assert.equal(why({}), "ok")
  assert.equal(why({ jobStatus: "inactive" }), "job_closed")
  assert.equal(why({ jobStatus: "inactive", actor: "hr" }), "job_closed")
  assert.equal(why({ candidateName: "Unknown Name" }), "name_missing")
  assert.equal(why({ phoneE164: "+911234567890" }), "phone_invalid")
  assert.equal(why({ suppressed: "opted_out" }), "opted_out")
  assert.equal(why({ suppressed: "opted_out", actor: "hr" }), "opted_out")
  assert.equal(why({ suppressed: "opted_out", actor: "candidate" }), "ok", "they asked us to call")
  assert.equal(why({ suppressed: "wrong_person", actor: "candidate" }), "wrong_person")
  assert.equal(why({ alreadyScreened: true }), "already_screened")
  assert.equal(why({ alreadyScreened: true, actor: "hr" }), "ok", "HR may re-screen on purpose")
  assert.equal(hasUsableName("Ananda.,"), true)
  assert.equal(hasUsableName("  "), false)
  assert.equal(isDialableNumber("+27821234567"), true)
})
test("the switch is off by default, stable per candidate, and can start with one job", () => {
  const keep = { ...process.env }
  delete process.env.CX_V2; delete process.env.CX_V2_JOBS; delete process.env.CX_V2_DISABLE
  assert.equal(cxEnabled("recovery", { jobId: "j1", candidateId: "c1" }), false)
  process.env.CX_V2_JOBS = "j1"
  assert.equal(cxEnabled("recovery", { jobId: "j1" }), true)
  assert.equal(cxEnabled("recovery", { jobId: "j2", candidateId: "c1" }), false)
  process.env.CX_V2 = "25"
  const on = Array.from({ length: 4000 }, (_, i) => cxEnabled("recovery", { candidateId: `cand-${i}` })).filter(Boolean).length
  assert.ok(on > 800 && on < 1200, String(on))
  assert.equal(cxBucket("cand-7"), cxBucket("cand-7"))
  process.env.CX_V2 = "on"; process.env.CX_V2_DISABLE = "reminders"
  assert.equal(cxEnabled("reminders", { jobId: "j1" }), false)
  process.env = keep
})

// Misreads found by replaying 694 real calls (scripts/audit-call-signals.ts).
test("real-call regressions: got a job, call-screening robot, long work answers, a late 'no'", () => {
  assert.equal(outcome(call("जी", "sir actually अभी मेरी job लगी है मैं अभी नहीं कर रहा job sorry")).ending, "not_interested")
  assert.equal(outcome(call("please say who you are and why you are calling", "the person you are calling is busy now i'll let them know you called")).ending, "missed")
  const long = "देखिए sir जो मेरे पास में team है उसको manage करने का तरीका है कि हम लोग उनके साथ थोड़ी देर बैठ कर training देते हैं और फिर उनका काम देखते हैं और retention का सबसे बड़ा part यही है"
  assert.equal(outcome(call("yes", long), "not_screened", 79).ending, "cut_off")
  assert.equal(outcome(call("Yeah", "Yeah", "no working"), "interrupted", 183).ending, "long_cut")
})

// Real words from short calls that the first version of the rules missed.
test("real call-back requests in mixed Hindi and English", () => {
  const cases: Array<[string[], string | null]> = [
    [["speak in english", "after half an hour sure  hello"], "2026-12-26T15:30:00"],
    [["कहां से", "क्या आप कल सुबह call कर सकते हैं मुझे"], "2026-12-27T10:00:00"],
    [["जी", "अभी time नहीं है इसलिए मैंने message किया था", "मैं सुबह बता देता दस बजे कर लेना call", "जी"], "2026-12-27T10:00:00"],
    [["नहीं sir अभी तो नहीं है पता नहीं मैं थोड़ा काम कर रहा हूं है ना", "मैं अब तो sir शाम को ही तो रहूंगा मैं"], "2026-12-26T18:00:00"],
    [["sir can i please call you back in five minutes"], "2026-12-26T15:05:00"],
    [["पांच minute बाद"], "2026-12-26T15:05:00"],
    [["हां जी कौन", "sir मैं अभी इस वक़्त तो office में हूं अगर आप थोड़ा like दो", "अभी कितना time हो रहा है", "आप कब तक available रहेंगे", "क्योंकि अभी तो मैं office में हूं ना तो", "आप सात बजे तक कर सकते हो call"], "2026-12-26T19:00:00"],
    [["नहीं sir अभी तो नहीं अभी तो बाहर हूं", "कल morning कल morning करते", "thank you"], "2026-12-27T10:00:00"],
    [["sir मैं थोड़ी देर में actually मैं meeting में करता हूं call पर"], null],
  ]
  for (const [said, want] of cases) {
    const r = outcome(call(...said))
    assert.equal(r.ending, "callback", said.join(" | "))
    if (want) assert.equal(r.callAt?.toISOString(), at(want), said.join(" | "))
    else assert.equal(r.message, "pick_time")
  }
})
test("'we already talked' or 'you called four times': stop and say sorry", () => {
  for (const said of [["हां बोलिए", "यह लेकर तो आप चार बार phone कर चुके हैं इसके बारे में"], ["अभी आपने अभी बात हुआ", "already we are discussing"], ["जी", "फ़िलहाल अभी मेरी आपसे शायद बात हुई थी  hello"]]) {
    const r = outcome(call(...said))
    assert.equal(r.ending, "already_spoke", said.join(" | "))
    assert.equal(r.callAt, null)
    assert.equal(r.handToHr, true)
  }
  assert.equal(outcome(call("मुझे call मत करना")).ending, "opted_out")
})

test("the agent said goodbye: finished, never cut off", () => {
  const hinglish = [HI, ...Array.from({ length: 8 }, () => ["user: main roz truck ka plan banata hoon", "assistant: Kaun si trip thi?"]).flat(), "assistant: Aapka bahut shukriya. Dhanyavaad, goodbye.", "user: Okay"].join("\n")
  assert.equal(outcome(hinglish, "not_screened", 234).ending, "screened")
  const short = call("Yes, good time", "I handle trips", "four trucks", "yes") + "\nassistant: That's all my questions, thank you. Goodbye.\nuser: Ok, bye"
  const r = outcome(short, "not_screened", 77)
  assert.deepEqual([r.ending, r.message, r.callAt], ["screened", null, null])
  assert.equal(outcome(short, "not_screened", 30).message, null)
  assert.equal(outcome(short, "incomplete", 77).ending, "finished_short")
  const badLine = call("Hello", "I can't hear you", "hello") + "\nassistant: Okay, we'll call you back. I'm also sending a WhatsApp. Goodbye."
  assert.equal(outcome(badLine, "not_screened", 50).ending, "cut_off", "a bad line is still retried")
  assert.equal(outcome(call("yes", "I handle the"), "interrupted", 58).message, "cut_off")
})
test("spoken clock times, with a fixed now", () => {
  const cases: Array<[string, string, string]> = [
    ["three thirty", "14:17", "2026-12-26T15:30:00"], ["three thirty three thirty", "14:17", "2026-12-26T15:30:00"],
    ["three thirty", "17:00", "2026-12-27T15:30:00"], ["three thirty", "06:00", "2026-12-26T15:30:00"],
    ["teen bajke tees minute", "14:17", "2026-12-26T15:30:00"], ["तीन बजकर तीस मिनट", "14:17", "2026-12-26T15:30:00"],
    ["साढ़े तीन बजे", "14:17", "2026-12-26T15:30:00"], ["saadhe teen baje", "14:17", "2026-12-26T15:30:00"], ["half past three", "14:17", "2026-12-26T15:30:00"],
    ["quarter to four", "14:17", "2026-12-26T15:45:00"], ["पौने पांच", "14:17", "2026-12-26T16:45:00"], ["sawa chaar", "14:17", "2026-12-26T16:15:00"], ["सवा चार बजे", "14:17", "2026-12-26T16:15:00"],
    ["five forty five", "14:17", "2026-12-26T17:45:00"], ["four fifteen", "14:17", "2026-12-26T16:15:00"], ["teen baje", "14:17", "2026-12-26T15:00:00"],
    ["after half an hour", "14:17", "2026-12-26T14:47:00"], ["kal subah das baje", "14:17", "2026-12-27T10:00:00"], ["evening 6", "14:17", "2026-12-26T18:00:00"], ["6 baje", "14:17", "2026-12-26T18:00:00"],
  ]
  for (const [phrase, clock, want] of cases) assert.equal(parseCallbackPhrase(phrase, new Date(`2026-12-26T${clock}:00+05:30`))?.toISOString(), at(want), `${phrase} at ${clock}`)
  for (const p of ["three thirty trucks", "I handle two twenty ton trucks", "sixty trucks"]) assert.equal(parseCallbackPhrase(p, NOW), null, p)
})
test("callback signals from the agent's words, and what is not a callback", () => {
  const said = (...lines: string[]) => lines.join("\n")
  const r = outcome(said(HI, "user: no no", "assistant: No problem. What time should I call you?", "user: half past four", "assistant: Okay, I've noted 4:30 pm for the call. You'll get a WhatsApp to confirm. Goodbye."))
  assert.deepEqual([r.ending, r.callAt?.toISOString()], ["callback", at("2026-12-26T16:30:00")])
  // What the agent said back is what the candidate agreed to.
  const fixed = outcome(said(HI, "user: busy", "assistant: What time should I call you?", "user: five thirty no no six thirty", "assistant: Okay, I'll call you at 6:30 pm. Goodbye."))
  assert.equal(fixed.callAt?.toISOString(), at("2026-12-26T18:30:00"))
  assert.equal(outcome(call("no, not now")).ending, "not_now")
  const stop = outcome(said(HI, "user: don't call me again", "assistant: Understood. We won't call you again. Goodbye.", "user: not at six pm also"))
  assert.deepEqual([stop.ending, stop.callAt], ["opted_out", null])
  const work = said(HI, "user: yes", "assistant: What do you handle yourself?", "user: main vendor ko call karta hoon", "assistant: Which vendor?")
  assert.equal(outcome(work, "interrupted", 50).ending, "cut_off")
  const noted = said(HI, "user: yes", "assistant: What do you handle?", "user: dispatch for north", "assistant: Noted. How many trucks?")
  assert.equal(outcome(noted, "interrupted", 50).ending, "cut_off")
})
