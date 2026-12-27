import { parseSegments } from "@/lib/call-coverage"

/**
 * What the candidate asked for, and how the call went, read from the transcript.
 *
 * Bolna gives us no structured outcome (the agent only speaks), so before this
 * "call me later" and "don't call me again" were said, acknowledged out loud
 * and then lost. Pure rules, no LLM: an opt-out must not depend on a model.
 */
export interface CallSignals {
  optedOut: boolean
  wrongPerson: boolean
  notInterested: boolean
  /** The candidate asked to be called another time. */
  callbackRequested: boolean
  /** What the agent said it would do ("3:30 baje call karenge"): the time the candidate heard and agreed to. */
  agentPromise: string | null
  /** Their words, for the time parser and for HR. */
  callbackText: string | null
  /** Said no to "is this a good time?" and nothing else. */
  notNow: boolean
  cannotHear: boolean
  /** Answered by a call-screening assistant: nobody was reached. */
  callScreener: boolean
  /** "We already talked" / "you have called me four times". */
  alreadySpoke: boolean
  candidateTurns: number
  candidateWords: number
  /** "Hello?" turns after the first: the candidate could not hear us. */
  helloTurns: number
  stillThereCount: number
  agentClosed: boolean
  /** The agent hung up before the candidate had spoken twice. */
  agentEndedEarly: boolean
}

const OPT_OUT =
  /(?:don'?t|do not|never|stop|please stop)\s+(?:ever\s+)?(?:call(?:ing)?|phone|phoning|contact(?:ing)?|messag(?:e|ing))(?:\s+me)?(?:\s+(?:again|anymore|any more|ever))?|remove my (?:number|name)|(?:dobara|phir se|wapas|aage se)\s+(?:call|phone)\s+(?:mat|na)|(?:call|phone)\s+mat\s+(?:karna|karo|kijiye|kariye|kar)|(?:दोबारा|फिर से)?\s*(?:कॉल|फोन|फ़ोन)\s*मत\s*(?:करना|करो|कीजिए|करिए)/i
/** "Don't call me now, call at six" is a callback, not an opt-out. */
const JUST_NOT_NOW = /\b(now|right now|today|abhi|aaj|this time|at this time)\b|अभी|आज/i
const CALL_LATER =
  /call (?:me )?(?:back|later|after|tomorrow|at|in|around|on|again (?:at|after|in|tomorrow))|(?:baad|bad) (?:mein|me)\b|(?:kal|thodi der|ghante|minute|baje|shaam|sham|subah).{0,25}(?:call|phone|baat)|(?:call|phone|baat).{0,25}(?:kal\b|baad|thodi der|baje|shaam|subah)|बाद में|थोड़ी देर|(?:कल|बजे|घंटे|शाम|सुबह).{0,25}(?:कॉल|फोन|बात)|(?:busy|driving|in a meeting|not a good time|at work|on duty)|\babhi (?:busy|nahi|time nahi)|अभी (?:बिज़ी|बिजी|नहीं|टाइम नहीं)|गाड़ी चला/i
const WRONG_PERSON =
  /wrong number|wrong person|galat number|(?:i am|i'm|this is|main) not (?:him|her|that person)|no one (?:by|of|with) that name|(?:main|mai|mein) (?:woh|vo) nahi|(?:unka|uska) (?:number nahi|phone hai)|he is not (?:here|available)|she is not (?:here|available)|(?:i am|i'm) his (?:wife|brother|father|son|friend)|(?:i am|i'm) her (?:husband|brother|father|son|friend)|गलत नंबर|ग़लत नंबर|रॉन्ग नंबर|रोंग नंबर/i
const NOT_INTERESTED =
  /not interested|no interest|interest(?:ed)? nahi|nahi chahiye job|(?:already|got) (?:placed|joined|a job)|not looking (?:for|to)|got placed|job (?:mil|lag) ?(?:gayi|gai|gi)|job (?:मिल|लग)|इंटरेस्ट(?:ेड)? नहीं|(?:नौकरी|जॉब) (?:मिल|लग)/i
/** A phone's call-screening assistant answered, not a person. */
const CALL_SCREENER = /say who you are and why|person you(?:'re| are) (?:calling|trying to reach)|reason for your call|sharing your name and the reason/i
const CANNOT_HEAR =
  /(?:can'?t|cannot|can not|not able to|unable to) hear|not audible|voice (?:is )?(?:breaking|not clear)|awaa?z nahi|sunai nahi|awaaz .{0,15}nahi|kat rahi|आवाज़? नहीं|सुनाई नहीं|आवाज़? कट/i
const HELLO_ONLY = /^(?:hello+|hallo|helo|हेलो|हैलो|हलो)(?:[\s,.?!।]+(?:hello+|हेलो|हैलो|हलो|sir|ma'?am|ji|जी))*[\s,.?!।]*$/i
const NO_ONLY = /^(?:no+|nope|nahi|nahin|not now|abhi nahi|नहीं|अभी नहीं|no,? not now|no thank(?:s| you))[\s,.!।]*(?:sir|ma'?am|ji)?[\s,.!।]*$/i
const STILL_THERE = /are you (?:still )?there|kya aap (?:line par|sun)/i
const AGENT_CLOSING = /goodbye|good bye|dhanyavaad|call you back|won'?t (?:call|contact) you again/i

/** They say we have already spoken, or that we keep ringing. */
const ALREADY_SPOKE = /already (?:we (?:are|have)|discuss|spoke|spoken|talked|had|done|gave)|baat (?:hui|ho (?:chuki|gayi|gai))|baar (?:call|phone) kar chuke|(?:first|pehle) .{0,12}ho (?:chuka|gaya)|(?:already|phir se|again) (?:called|calling) me/i
/** Busy at this moment. Read only at the start of a short call. */
const BUSY_NOW = /time nahi|thodi der mein|meeting mein|abhi (?:to |toh )?(?:nahi|busy|kaam|office|bahar)|(?:office|meeting|bahar|gaadi|duty|drive|driving) (?:mein |me |par |pe )?(?:hoon|hun|hu)\b|kaam kar rah[ai]|(?:am|on|in) (?:a |the )?(?:vehicle|meeting|driving|bike|office)/i
const IN_A_WHILE = /(?:after|in) .{0,14}(?:minutes?|hours?)|(?:minutes?|ghant[ae]|hours?) (?:ke )?baad|(?:kal|parso) (?:subah|shaam|morning|evening|dopahar)|baje .{0,20}(?:call|phone)/i

/**
 * Transcripts mix scripts inside one sentence ("कल सुबह call कर सकते हैं"), so
 * patterns written for one script miss them. Bring the words we look for into
 * Latin first.
 */
const LATIN: Array<[RegExp, string]> = [
  [/मैं/g, "main"], [/करता/g, "karta"], [/करती/g, "karti"], [/करूंगा|करूँगा/g, "karunga"], [/करूंगी|करूँगी/g, "karungi"], [/करेंगे/g, "karenge"], [/करते/g, "karte"], [/थोड़ा/g, "thoda"], [/किस/g, "kis"], [/कब/g, "kab"],
  [/कॉल/g, "call"], [/फ़ोन|फोन/g, "phone"], [/टाइम|समय|वक़्त|वक्त/g, "time"], [/अभी/g, "abhi"], [/बाद/g, "baad"],
  [/परसों/g, "parso"], [/कल/g, "kal"], [/आज/g, "aaj"], [/सुबह/g, "subah"], [/शाम/g, "shaam"], [/दोपहर/g, "dopahar"], [/बजे/g, "baje"],
  [/मिनट/g, "minute"], [/घंटे|घंटा/g, "ghante"], [/नहीं|नही/g, "nahi"], [/मत(?=\s|$)/g, "mat"], [/में/g, "mein"], [/थोड़ी|थोड़ी/g, "thodi"], [/देर/g, "der"],
  [/बिज़ी|बिजी/g, "busy"], [/ऑफिस|ऑफ़िस/g, "office"], [/मीटिंग/g, "meeting"], [/बाहर/g, "bahar"], [/गाड़ी|गाड़ी/g, "gaadi"], [/ड्यूटी/g, "duty"],
  [/काम/g, "kaam"], [/कर रहा/g, "kar raha"], [/कर रही/g, "kar rahi"], [/कर चुके/g, "kar chuke"], [/करना/g, "karna"], [/करो/g, "karo"], [/कीजिए|कीजिये/g, "kijiye"],
  [/हूँ|हूं/g, "hoon"], [/दोबारा/g, "dobara"], [/फिर से/g, "phir se"], [/बात/g, "baat"], [/हुई|हुआ/g, "hui"], [/हो चुका/g, "ho chuka"], [/हो चुकी/g, "ho chuki"], [/हो गया/g, "ho gaya"], [/हो गई/g, "ho gayi"],
  [/बार/g, "baar"], [/गलत|ग़लत/g, "galat"], [/नंबर/g, "number"], [/आवाज़|आवाज़|आवाज/g, "awaaz"], [/सुनाई/g, "sunai"], [/तो/g, "to"], [/रॉन्ग|रोंग/g, "wrong"],
]
/** The dot under ड़ / फ़ / ज़ can be stored two ways; drop it so both match. */
const plain = (t: string) => t.normalize("NFD").replace(/\u093c/g, "").normalize("NFC")
/** Whole words only: "निकल" is not "कल". */
const LATIN_WORDS = LATIN.map(([re, w]): [RegExp, string] => [
  new RegExp(`(?<![\\u0900-\\u097f])(?:${plain(re.source)})(?![\\u0900-\\u097f])`, "g"), w,
])
export function toLatin(text: string): string {
  return LATIN_WORDS.reduce((t, [re, w]) => t.replace(re, w), plain(text)).replace(/\s+/g, " ").trim()
}

/** The agent asks for a time. "Good time to talk?" is the opener, not this. */
const AGENT_ASKS_TIME = /(?:kis time|kitne baje|kab)\b.{0,20}\b(?:call|phone|baat)|what time\b.{0,20}\b(?:call|phone|suits?|works?|good)|when (?:should|can|shall|would|may)\b.{0,20}\b(?:call|phone)/i
/** The agent says it will ring again. */
const AGENT_WILL_CALL = /\b(?:i'?ll|i will|we'?ll|we will)\b.{0,15}\bcall\b|call(?: ?back)? (?:karenge|karunga|karte)|\bnoted\b.{0,80}\b(?:call|whatsapp)|note kar.{0,80}(?:call|whatsapp)/i
const AGENT_WONT_CALL = /won'?t call|will not call|call nahi/i
/** "No, I'll call you": only as the answer to "is this a good time?". */
const I_WILL_CALL = /\bmain\b.{0,25}\bcall kar(?:ta|ti|unga|ungi|te)|\bi(?:'ll| will) call\b|thoda baad/i
const GOOD_TIME = /good time|time to talk|can we talk|baat kar|baat ho/i

export function readCallSignals(input: { transcript: string; hangupBy?: string | null; hangupReason?: string | null }): CallSignals {
  const segs = parseSegments(input.transcript || "")
  const cand = segs.filter((s) => s.speaker === "candidate" && s.text.trim())
  const agent = segs.filter((s) => s.speaker === "ai" && s.text.trim())
  const said = cand.map((s) => s.text.trim())
  const texts = said.map(toLatin)
  const early = texts.slice(0, 4)

  const optedOut = texts.some((t) => {
    const m = OPT_OUT.exec(t)
    if (!m) return false
    if (/again|anymore|any more|ever|dobara|दोबारा|remove my/i.test(t)) return true
    return !JUST_NOT_NOW.test(t) && !CALL_LATER.test(t.replace(m[0], ""))
  })
  // Later in the call "wrong number" is a story from their work, not who they are.
  const wrongPerson = !optedOut && early.some((t) => WRONG_PERSON.test(t))
  const notInterested = !optedOut && early.some((t) => NOT_INTERESTED.test(t))
  const callScreener = early.some((t) => CALL_SCREENER.test(t))
  // A long early answer that mentions "thodi der" is about their work, unless
  // it says "call me …" outright.
  const asksLater = (t: string) => CALL_LATER.test(t) && (t.split(/\s+/).length <= 25 || /call me (?:back|later|after|at|tomorrow)/i.test(t))
  const words = texts.reduce((n, t) => n + t.split(/\s+/).filter(Boolean).length, 0)
  // After a real conversation, "ek minute" or "time nahi" is part of an answer.
  const shortCall = texts.length <= 8 && words <= 80
  const alreadySpoke = !optedOut && early.some((t) => ALREADY_SPOKE.test(t))
  const later = early.find((t) => asksLater(t) && (shortCall || /call me (?:back|later|after|at|tomorrow)/i.test(t))) || (shortCall ? early.find((t) => t.split(" ").length <= 20 && (IN_A_WHILE.test(t) || BUSY_NOW.test(t))) : undefined) || (texts.length <= 8 ? texts.find((t) => /call (?:me )?(?:back|later)|baad mein call|बाद में कॉल/i.test(t)) : undefined)
  const cannotHear = texts.some((t) => CANNOT_HEAR.test(t))
  const helloTurns = Math.max(0, texts.filter((t) => HELLO_ONLY.test(t)).length - (texts[0] && HELLO_ONLY.test(texts[0]) ? 1 : 0))

  // What the agent asked and promised is clearer than half-heard speech.
  let asked: string | undefined
  let selfCall: string | undefined
  let turn = -1
  let question = ""
  for (const s of segs) {
    if (s.speaker === "ai") {
      question = toLatin(s.text)
      continue
    }
    if (!s.text.trim()) continue
    turn++
    const t = texts[turn]
    const short = t.split(/\s+/).length <= 12
    if (!asked && short && AGENT_ASKS_TIME.test(question)) asked = t
    if (!selfCall && turn <= 1 && short && GOOD_TIME.test(question) && I_WILL_CALL.test(t)) selfCall = t
  }
  // "We'll call you back" is also what the agent says when the line is bad.
  const promise = shortCall && !cannotHear && helloTurns < 2
    ? agent.slice(-2).map((s) => s.text.trim()).filter((t) => AGENT_WILL_CALL.test(toLatin(t)) && !AGENT_WONT_CALL.test(toLatin(t))).pop() || null
    : null
  const wants = later || (shortCall ? asked || selfCall : undefined) || (promise && texts.length ? texts[texts.length - 1] : undefined)
  const callbackRequested = !optedOut && !wrongPerson && !notInterested && !callScreener && !alreadySpoke && !!wants
  // The time is often in the next answer ("when is good?" "after six").
  const callbackText = callbackRequested ? said.slice(texts.indexOf(wants!), texts.indexOf(wants!) + 6).join(" ") : null
  const agentHungUp = /plivo|bolna|agent/i.test(String(input.hangupBy || "")) && /end_call|agent/i.test(String(input.hangupReason || ""))

  return {
    optedOut,
    wrongPerson,
    notInterested,
    callbackRequested,
    callbackText,
    agentPromise: callbackRequested ? promise : null,
    notNow: !callbackRequested && !optedOut && !wrongPerson && !notInterested && words <= 20 &&
      // The answer to "is this a good time?", not a "no" later in the interview.
      NO_ONLY.test(texts[HELLO_ONLY.test(texts[0] || "") ? 1 : 0] || ""),
    cannotHear,
    callScreener,
    alreadySpoke,
    candidateTurns: texts.length,
    candidateWords: words,
    helloTurns,
    stillThereCount: agent.filter((s) => STILL_THERE.test(s.text)).length,
    // "Can't hear you, we'll call back. Goodbye" is a broken call, not an ending.
    agentClosed: agent.slice(-2).some((s) => AGENT_CLOSING.test(s.text) && (!AGENT_WILL_CALL.test(toLatin(s.text)) || AGENT_WONT_CALL.test(toLatin(s.text)))),
    agentEndedEarly: agentHungUp && texts.length < 2,
  }
}
