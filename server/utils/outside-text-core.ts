// Text from an app or from Docker, made safe to send to other services. Pure, unit-tested.

const MAX_LINES = 10
const MAX_LINE = 200
const MAX_TOTAL = 1200
const MAX_INPUT = 2000

/**
 * Make app output safe to send to other services. Anyone who can reach an app
 * can usually write to its log, so it can neither ping people nor break out of
 * a code block; and it may hold secrets, so masking too much is fine. Masks
 * before it shortens, and drops the word an endless line is cut in: half a
 * token no longer looks like one.
 */
export function outsideText(lines: string[]): string {
  const out = lines
    .flatMap((l) => l.split(/\r?\n/))
    .map((l) => (l.length > MAX_INPUT ? l.slice(0, MAX_INPUT).replace(/\S+$/, '') : l))
    .map((l) =>
      l
        // colour codes, then every other control character
        .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '')
        .replace(/([a-z][a-z0-9+.-]*:\/\/)\S+@/gi, '$1***@')
        // the rest of the line: a value may contain spaces, quotes or commas
        .replace(/((?:pass(?:word|wd|phrase)?|pwd|secret|token|credential|api[-_]?key|private[-_]?key|access[-_]?key|auth|cookie|session)[\w.-]*["']?\s*[:=]\s*).+$/i, '$1***')
        .replace(/\b(bearer|basic)\s+\S+/gi, '$1 ***')
        .replace(/\beyJ[\w-]+\.[\w.-]+/g, '***')
        // long ids with letters and digits (API keys, hashes), and lines of a key file
        .replace(/(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{24,}/gi, '***')
        .replace(/[A-Za-z0-9+/]{60,}={0,2}/g, '***')
        // an invisible space after @ and < stops @everyone, @here, @room, <!channel>, <@user> and <url|text>
        .replace(/[@<]/g, '$&\u200b')
        .replace(/`{3,}/g, "'''")
        .trimEnd(),
    )
    .filter((l) => l.trim())
    .slice(-MAX_LINES)
    .map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l))
  while (out.length > 1 && out.join('\n').length > MAX_TOTAL) out.shift()
  return out.join('\n')
}
