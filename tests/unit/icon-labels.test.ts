import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { ICONS, iconMarkup } from "../../src/web/public/icons.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const publicDir = path.join(repoRoot, "src/web/public")

const appJs = readFileSync(path.join(publicDir, "app.js"), "utf8")

const html = readFileSync(path.join(publicDir, "index.html"), "utf8")

const css = readFileSync(path.join(publicDir, "styles.css"), "utf8")

const design = readFileSync(path.join(repoRoot, "DESIGN.md"), "utf8")

const HOVER_BLOCK = "@media (hover: hover) and (pointer: fine)"

const RULE = /([^{}]*)\{([^{}]*)\}/g

const HIDING = /(?:display:\s*none|position:\s*absolute|visibility:\s*hidden|clip-path)/

interface CssRule {
  selector: string
  body: string
}

function rules(sheet: string): CssRule[] {
  const found: CssRule[] = []
  for (const match of sheet.matchAll(RULE)) {
    found.push({ selector: (match[1] ?? "").trim(), body: match[2] ?? "" })
  }
  return found
}

function splitBlock(sheet: string, selector: string): { body: string; outside: string } {
  const start = sheet.indexOf(selector)
  assert.ok(start >= 0, `styles.css must declare ${selector}`)
  const open = sheet.indexOf("{", start)
  assert.ok(open > start, `${selector} must open a block`)
  let depth = 0
  for (let index = open; index < sheet.length; index += 1) {
    if (sheet[index] === "{") depth += 1
    if (sheet[index] === "}") depth -= 1
    if (depth === 0) {
      return { body: sheet.slice(open + 1, index), outside: sheet.slice(0, start) + sheet.slice(index + 1) }
    }
  }
  assert.fail(`${selector} never closes`)
}

const statusIcons = ["play", "clock", "link", "file", "user", "filter"]

test("every status icon the client draws is a vendored entry, so no label hides behind an empty bubble", () => {
  for (const name of statusIcons) {
    assert.notEqual(
      ICONS[name],
      undefined,
      `app.js draws "${name}", but icons.js has no such entry: iconMarkup returns "" and the row keeps its words hidden behind an invisible icon`,
    )
    assert.match(
      iconMarkup(name),
      /^<span class="icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="18" height="18" fill="none"/,
      `"${name}" must be an 18x18 body inside the transparent 24x24 frame DESIGN.md §6.2 draws`,
    )
  }
  assert.equal(iconMarkup("no-such-icon"), "", "an unknown name is silent, which is exactly why the names above are checked by value")
})

test("the six new names carry the six meanings the cards and the rail need", () => {
  assert.match(appJs, /iconLabel\(stateEl, "play"\)/, "a focus row that is doing says 在跑 with the play mark")
  assert.match(appJs, /if \(kind === "condition"\) return "filter"/, "waiting on a condition is a filter, not a job")
  assert.match(appJs, /if \(kind === "proposal"\) return "file"/, "waiting on a proposal is a file")
  assert.match(appJs, /if \(kind === "user"\) return "user"/, "waiting on you is a person")
  assert.match(appJs, /if \(kind === "signal"\) return "clock"/, "a signal is a wait until a time")
  assert.match(appJs, /return "link"/, "a job or a focus is a link, and it is the fallback")
  assert.match(appJs, /iconLabel\(timed, "clock"\)/, "a schedule is a clock")
  assert.match(appJs, /iconLabel\(el\("button", "worker-stop", "停止"\), "stop"\)/, "the worker row's stop keeps the vendored stop mark")
  assert.match(html, /data-icon="link"/, "the connection row draws the link mark")
  assert.match(html, /data-icon="settings"/, "the settings row draws the settings mark")
})

test("the words a status icon replaces stay in the row as its label, its name and its tooltip", () => {
  assert.match(html, /<p class="side-conn icon-host" data-tip="连接中">/)
  assert.match(html, /id="conn-text">连接中<\/span>/, "the connection words are still the label's own text")
  assert.match(
    appJs,
    /const label = host\.textContent/,
    "the tooltip is built from the row's own words, never from the icon's name and never from a hard-coded string",
  )
  assert.match(appJs, /frame\.dataset\.tip = label/)
  assert.match(appJs, /frame\.append\(el\("span", "icon-label", label\)\)/, "the label is a sibling of the icon, not its replacement")
  assert.match(
    appJs,
    /if \(els\.connText\.parentElement\) els\.connText\.parentElement\.dataset\.tip = els\.connText\.textContent/,
    "已连接 and 连接断开 reach the tooltip from the one setter that writes them, so the tooltip cannot drift",
  )
  assert.match(html, /<span class="icon-host" data-tip="设置">/)
})

test("the label hides and the tooltip paints only where a pointer can hover", () => {
  const { body, outside } = splitBlock(css, HOVER_BLOCK)
  const label = rules(body).filter((rule) => rule.selector === ".icon-host .icon-label")
  assert.equal(label.length, 1, "the hidden label must be declared inside the fine-pointer block, and nowhere else")
  assert.match(label[0].body, /position: absolute/, "a hidden label is taken out of the line instead of shifting it")
  assert.match(label[0].body, /clip-path: inset\(50%\)/, "the words stay in the accessibility tree while they leave the line")
  const tips = rules(body).filter((rule) => rule.body.includes("attr(data-tip)"))
  assert.ok(tips.length > 0, "content: attr(data-tip) must live inside the same block as the hiding")
  assert.match(tips[0].body, /pointer-events: none/, "a tooltip that eats the pointer steals the press under it")
  assert.ok(tips[0].selector.includes(":hover"), "the tooltip is summoned by the pointer, so only a pointer may see it")
  assert.deepEqual(
    rules(outside)
      .filter((rule) => rule.body.includes("attr(data-tip)"))
      .map((rule) => rule.selector),
    [],
    "a tooltip rule outside the block paints a surface a touch screen can never summon",
  )
  assert.deepEqual(
    rules(outside)
      .filter((rule) => rule.selector.includes(".icon-label") && HIDING.test(rule.body))
      .map((rule) => rule.selector),
    [],
    "hiding the label outside the block deletes the words on a touch screen, where DESIGN.md §8.1 shows the same content a desktop shows",
  )
  assert.match(css, /\.icon-host \{\n  position: relative;\n\}/, "the tooltip anchors to absolute positioning inside the scrolling line it belongs to, never to the viewport")
})

test("no textContent write can land on a node that carries an icon", () => {
  assert.match(appJs, /els\.connText\.textContent = ok \? "已连接" : "连接断开"/, "the drawer head keeps its own label from the one setter")
  assert.match(appJs, /els\.barConn\.textContent = ok \? "已连接" : "连接断开"/, "one boolean still writes both connection labels")
  assert.match(appJs, /if \(els\.sendLabel\) els\.sendLabel\.textContent = label/, "the composer still writes its own label")
  assert.match(
    html,
    /<span class="icon" data-icon="link" aria-hidden="true"><\/span>\n            <span class="status-value icon-label" id="conn-text">连接中<\/span>/,
    "the connection icon is the label's sibling, so the write above cannot clear it on the second poll",
  )
  assert.match(
    html,
    /<span class="icon-host" data-tip="设置">\n              <span class="icon" data-icon="settings" aria-hidden="true"><\/span>/,
    "the settings icon is inside the row, and no code writes that row's textContent",
  )
})

test("the long text DESIGN.md keeps out of icons is still words", () => {
  assert.match(html, /placeholder="加一条，Enter 保存；等到、等确认、定时写在后面"/)
  assert.match(html, /placeholder="说点什么…"/)
  assert.match(
    html,
    /<p class="panel-empty" id="focus-empty" hidden>没有 focus，在上方输入，回车就建一条<\/p>/,
    "the empty state is a sentence, not a status, and it stays on screen",
  )
  assert.match(appJs, /const label = running \? "停止" : "发送"/, "the composer keeps both of its words")
  assert.match(appJs, /els\.emptyLine\.textContent = `这是 \$\{name\}：/, "the empty state is still written as a sentence")
  assert.match(appJs, /els\.input\.placeholder = running \? "它在跑…" : "说点什么…"/, "a placeholder is a sentence and never becomes a mark")
  assert.match(
    design,
    /A long sentence — a message body, a thought, a proposal explanation, an input placeholder, the\n   empty-state line — never becomes an icon\./,
    "the rule and the code have to say the same thing about long text",
  )
  assert.doesNotMatch(
    design,
    /An icon never stands in for text/,
    "leaving the replaced rule in place would make every status icon in this commit a violation",
  )
})
