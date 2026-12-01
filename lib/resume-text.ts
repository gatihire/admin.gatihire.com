import { createHash } from "node:crypto"

/**
 * Resume text arrives from several extractors: plain text, PDF text, HTML, and
 * — for a stubborn 7.7% of the production library — raw WordprocessingML
 * (`<w:p><w:r><w:t>…`). Sending that markup to Gemini wastes tokens, hides the
 * real CV behind tags, and produced prompts whose "resume" began with
 * `<w:tab/><w:rPr>`. Clean once, here, and use this helper everywhere a resume
 * is placed in a prompt.
 */
export function cleanResumeText(input: unknown): string {
  if (input == null) return ""
  let text = String(input)
  if (!text.trim()) return ""

  // WordprocessingML structure. Do this before the generic tag strip so
  // paragraph and tab boundaries survive as whitespace instead of gluing words.
  text = text
    .replace(/<w:br[^>]*\/?>/gi, "\n")
    .replace(/<w:cr[^>]*\/?>/gi, "\n")
    .replace(/<\/w:p>/gi, "\n")
    .replace(/<w:tab[^>]*\/?>/gi, " ")
    .replace(/<w:instrText[^>]*>[\s\S]*?<\/w:instrText>/gi, " ")

  // HTML block elements that commonly appear when a resume is pasted.
  text = text.replace(/<\/?(?:p|div|li|tr|br|h[1-6])[^>]*>/gi, "\n")

  // Strip any remaining tags but keep their inner text (`<w:t>Java</w:t>` ->
  // `Java`). This is deliberately not `replace(/<[^>]*>/g, "")` on the whole
  // document because that also removes the text between `<w:t>` tags in some
  // malformed files.
  text = text.replace(/<[^>]+>/g, " ")

  text = decodeEntities(text)

  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    ndash: "–",
    mdash: "—",
    rsquo: "’",
    lsquo: "‘",
    rdquo: "”",
    ldquo: "“",
  }
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (match, name) => named[String(name).toLowerCase()] ?? match)
}

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return " "
  try {
    return String.fromCodePoint(code)
  } catch {
    return " "
  }
}

export interface ResumePromptOptions {
  /** Hard cap. Defaults to 8,000 characters, roughly 2,000 tokens. */
  maxChars?: number
  /** Must-have keywords used to keep the most relevant middle paragraphs. */
  keywords?: string[]
  /** Characters kept from the top of the CV (name, headline, latest role). */
  headChars?: number
  /** Characters kept from the end (education, certifications, languages). */
  tailChars?: number
}

/**
 * Keep the parts of a resume that matter for a screening prompt.
 *
 * A 4,300-character average resume does not fit whole in every prompt, but the
 * old 400-character cut threw away almost all of it. This keeps the header and
 * the most recent/trailing sections, then fills the middle with paragraphs that
 * mention the job's must-haves. Deterministic and cheap — no model call.
 */
export function resumeForPrompt(input: unknown, options: ResumePromptOptions = {}): string {
  const text = cleanResumeText(input)
  if (!text) return ""

  const maxChars = Math.max(800, options.maxChars ?? 8000)
  if (text.length <= maxChars) return text

  // Share the budget: header + tail must fit inside maxChars with room for the
  // separator, otherwise a tiny cap silently drops the tail we promised to keep.
  const separator = 8
  const headChars = Math.max(200, Math.min(options.headChars ?? 2600, Math.floor(maxChars * 0.55)))
  const tailChars = Math.max(200, Math.min(options.tailChars ?? 1800, maxChars - headChars - separator))
  const head = text.slice(0, headChars).trimEnd()
  const tail = text.slice(-tailChars).trimStart()

  const keywords = (options.keywords || [])
    .map((k) => String(k || "").trim().toLowerCase())
    .filter((k) => k.length >= 3)
  if (keywords.length === 0) {
    return `${head}\n\n…\n\n${tail}`.slice(0, maxChars)
  }

  const middleStart = headChars
  const middleEnd = Math.max(middleStart, text.length - tailChars)
  const middle = text.slice(middleStart, middleEnd)
  const paragraphs = middle
    .split(/\n{2,}|(?<=\.)\s+(?=[A-Z])/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 40)

  const scored = paragraphs
    .map((paragraph, index) => {
      const lower = paragraph.toLowerCase()
      const hits = keywords.reduce((n, keyword) => (lower.includes(keyword) ? n + 1 : n), 0)
      return { paragraph, index, hits }
    })
    .filter((p) => p.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.index - b.index)

  const budget = Math.max(0, maxChars - head.length - tail.length - 8)
  const picked: string[] = []
  let used = 0
  for (const item of scored) {
    if (used + item.paragraph.length + 2 > budget) continue
    picked.push(item.paragraph)
    used += item.paragraph.length + 2
  }

  // Preserve document order for whatever was selected from the middle.
  const ordered = picked
    .map((paragraph) => ({ paragraph, at: middle.indexOf(paragraph) }))
    .sort((a, b) => a.at - b.at)
    .map((p) => p.paragraph)

  return [head, ordered.join("\n\n"), tail].filter(Boolean).join("\n\n…\n\n").slice(0, maxChars)
}

/** Stable content hash for cache keys and change detection. */
export function resumeHash(input: unknown): string {
  return createHash("sha256").update(cleanResumeText(input)).digest("hex").slice(0, 24)
}
