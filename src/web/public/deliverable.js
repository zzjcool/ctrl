const DELIVERABLE_LABEL = /^([\u3400-\u9fffA-Za-z0-9][\u3400-\u9fffA-Za-z0-9 \uFF08\uFF09（），,、/·.-]{0,48}：)(?=\S)/u

const DELIVERABLE_PATH = /(^|[^A-Za-z0-9_./-])(\/?(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:tsx?|mts|cts|jsx?|mjs|cjs|css|scss|html|json|ya?ml|md|sh|sql|toml)(?::\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)?)(?![A-Za-z0-9_])/g

const DELIVERABLE_HASH = /(^|[^A-Za-z0-9_-])((?:commit|merge)\s+[0-9a-f]{7,40})(?![A-Za-z0-9_-])/gi

const DELIVERABLE_BLOCK = /^ {0,3}(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||`{3,}|~{3,}|([-*_])(?: *\1){2,})/

const DELIVERABLE_INDENT = /^(?: {4}|\t)/

function deliverableStash(text, stash) {
  const token = `\u0000${stash.length}\u0000`
  stash.push(text)
  return token
}

function deliverableProtect(line, stash) {
  let out = ""
  let index = 0
  while (index < line.length) {
    if (line[index] === "`") {
      const end = line.indexOf("`", index + 1)
      if (end !== -1) {
        out += deliverableStash(line.slice(index, end + 1), stash)
        index = end + 1
        continue
      }
    }
    const rest = line.slice(index)
    const link = /^!?\[[^\]\n]*\]\([^)\n]*\)/u.exec(rest)
    if (link !== null) {
      out += deliverableStash(link[0], stash)
      index += link[0].length
      continue
    }
    const url = /^https?:\/\/[^\s<>]+/u.exec(rest)
    if (url !== null) {
      out += deliverableStash(url[0], stash)
      index += url[0].length
      continue
    }
    out += line[index]
    index += 1
  }
  return out
}

function deliverableCode(line, stash) {
  const protectedLine = deliverableProtect(line, stash)
  return protectedLine
    .replace(DELIVERABLE_PATH, (_, lead, token) => `${lead}\`${token}\``)
    .replace(DELIVERABLE_HASH, (_, lead, token) => `${lead}\`${token}\``)
    .replace(/(^|[^~])~(?![~])/gu, "$1\\~")
}

function deliverableRestore(line, stash) {
  return line.replace(/\u0000(\d+)\u0000/gu, (_, raw) => stash[Number(raw)] ?? "")
}

function deliverableInline(line) {
  const stash = []
  return deliverableRestore(deliverableCode(line, stash), stash)
}

function deliverablePlain(line) {
  if (DELIVERABLE_INDENT.test(line)) return false
  if (DELIVERABLE_BLOCK.test(line)) return false
  if (/^ {0,3}</u.test(line)) return false
  return true
}

function deliverableLabelOf(line) {
  if (!deliverablePlain(line)) return null
  const found = DELIVERABLE_LABEL.exec(line)
  if (found === null) return null
  const head = found[1]
  if (head.length < 2 || head.length > 50) return null
  return head
}

function deliverableStyleLine(line) {
  const head = deliverableLabelOf(line)
  if (head === null) return deliverableInline(line)
  const tail = line.slice(head.length)
  return `**${deliverableInline(head)}** ${tail === "" ? "" : deliverableInline(tail)}`
}

function deliverableMarkdown(raw) {
  const lines = String(raw ?? "").replace(/\r\n?/gu, "\n").split("\n")
  const out = []
  let fence = ""
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)
    if (marker !== null) {
      const char = marker[1][0]
      if (fence === "") fence = char
      else if (fence === char) fence = ""
      out.push(line)
      continue
    }
    if (fence !== "") {
      out.push(line)
      continue
    }
    if (DELIVERABLE_INDENT.test(line) || /^ {0,3}</u.test(line)) {
      out.push(line)
      continue
    }
    if (line.trim() === "") {
      out.push(line)
      continue
    }
    const head = deliverableLabelOf(line)
    if (head !== null && out.length > 0) {
      const previous = out[out.length - 1]
      if (previous !== undefined && previous.trim() !== "") out.push("")
    }
    out.push(deliverableStyleLine(line))
  }
  return out.join("\n")
}

export { deliverableMarkdown, deliverableLabelOf }
