function thematicMarks(rest) {
  const first = rest[0]
  if (first !== "-" && first !== "*" && first !== "_") return null
  let marks = 0
  for (let index = 0; index < rest.length; index += 1) {
    const char = rest[index]
    if (char === first) {
      marks += 1
      continue
    }
    if (char === " " || char === "\t") continue
    return null
  }
  return marks
}

function classifyHash(rest, index, atEnd) {
  let count = 0
  while (count < rest.length && rest[count] === "#" && count < 7) count += 1
  if (count > 6) return { kind: "paragraph", markerLen: 0 }
  if (count === rest.length) {
    if (atEnd !== true) return { kind: "pending" }
    return { kind: "heading", level: count, markerLen: index + count }
  }
  if (rest[count] === " ") return { kind: "heading", level: count, markerLen: index + count + 1 }
  return { kind: "paragraph", markerLen: 0 }
}

function classifyFence(rest, index, atEnd) {
  const first = rest[0]
  let count = 0
  while (count < rest.length && rest[count] === first) count += 1
  if (count >= 3 && count === rest.length && atEnd !== true) return { kind: "pending" }
  if (count >= 3) return { kind: "fence", fenceChar: first, fenceLen: count, markerLen: index + count }
  if (count === rest.length && atEnd !== true) return { kind: "pending" }
  return { kind: "paragraph", markerLen: 0 }
}

function classifyBullet(rest, index) {
  if (rest[1] === " " || rest[1] === "\t") return { kind: "list", ordered: false, markerLen: index + 2 }
  if (rest.length === 1) return { kind: "list", ordered: false, markerLen: index + 1 }
  return { kind: "paragraph", markerLen: 0 }
}

function classifyOrdered(rest, index, atEnd) {
  let count = 0
  while (count < rest.length && rest[count] >= "0" && rest[count] <= "9" && count < 10) count += 1
  if (count === rest.length && atEnd !== true) return { kind: "pending" }
  const punct = rest[count]
  if (punct !== "." && punct !== ")") return { kind: "paragraph", markerLen: 0 }
  if (count + 1 === rest.length && atEnd !== true) return { kind: "pending" }
  const start = Number(rest.slice(0, count))
  if (count + 1 === rest.length) return { kind: "list", ordered: true, start, markerLen: index + count + 1 }
  if (rest[count + 1] === " " || rest[count + 1] === "\t") return { kind: "list", ordered: true, start, markerLen: index + count + 2 }
  return { kind: "paragraph", markerLen: 0 }
}

function classifyQuote(rest, index, atEnd) {
  if (rest.length === 1 && atEnd !== true) return { kind: "pending" }
  const take = rest[1] === " " ? 2 : 1
  return { kind: "quote", markerLen: index + take }
}

function classifyLead(raw, atEnd) {
  if (raw === "") return { kind: "pending" }
  let index = 0
  let spaces = 0
  while (index < raw.length && raw[index] === " " && spaces < 4) {
    spaces += 1
    index += 1
  }
  if (index === raw.length) {
    if (spaces > 3 || atEnd === true) return { kind: "paragraph", markerLen: 0 }
    return { kind: "pending" }
  }
  if (spaces > 3) return { kind: "paragraph", markerLen: 0 }
  const rest = raw.slice(index)
  const first = rest[0]
  if (first === "|") return { kind: "table", markerLen: index }
  const marks = thematicMarks(rest)
  if (marks !== null) {
    if (marks >= 3) {
      if (atEnd !== true) return { kind: "pending" }
      return { kind: "hr", markerLen: raw.length }
    }
    if (atEnd !== true) return { kind: "pending" }
  }
  if (first === "#") return classifyHash(rest, index, atEnd)
  if (first === "`" || first === "~") return classifyFence(rest, index, atEnd)
  if (first === "-" || first === "*" || first === "+") return classifyBullet(rest, index)
  if (first >= "0" && first <= "9") return classifyOrdered(rest, index, atEnd)
  if (first === ">") return classifyQuote(rest, index, atEnd)
  return { kind: "paragraph", markerLen: 0 }
}

export { classifyLead }
