import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { Session, physicalLineCount, resolvePaths, storeFile } from "../../src/engine/log.ts"
import type { SessionEvent } from "../../src/engine/types.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

async function homeWith(lines: string[]): Promise<{ home: string; file: string }> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-seq-"))
  dirs.push(home)
  const file = resolvePaths(home).eventsFile("main")
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, lines.map((line) => `${line}\n`).join(""), "utf8")
  return { home, file }
}

function record(seq: number, text: string): string {
  return JSON.stringify({
    id: `evt-${seq}`,
    seq,
    ts: `2026-11-20T08:00:${String(seq).padStart(2, "0")}.000Z`,
    type: "user_message",
    data: { text },
  })
}

function seqs(events: SessionEvent[]): number[] {
  return events.map((event) => event.seq)
}

test("a skipped corrupt line keeps the file position as the seq, and append continues from it", async () => {
  const { home, file } = await homeWith([record(0, "first"), "{not json at all", record(2, "third"), record(3, "fourth")])
  assert.equal(physicalLineCount(file), 4, "every line occupies a slot, valid or not")

  const session = new Session("main", home)
  const replayed = session.events()
  assert.deepEqual(seqs(replayed), [0, 2, 3], "the corrupt line is dropped but its slot is not renumbered away")

  const appended = session.appendUserMessage("fifth")
  assert.equal(appended.seq, 4, "append assigns the next physical line, the same slot the replay will show")

  const reread = new Session("main", home).events()
  assert.deepEqual(seqs(reread), [0, 2, 3, 4], "a fresh replay returns the very seq append assigned")
  assert.equal(reread.at(-1)?.id, appended.id)

  const db = new DatabaseSync(storeFile(resolvePaths(home)))
  try {
    const rows = db.prepare("SELECT seq FROM events WHERE session_id = 'main' ORDER BY seq").all() as Array<{
      seq: number
    }>
    assert.deepEqual(rows.map((row) => Number(row.seq)), [0, 2, 3, 4], "the mirror stores the same seq as the file")
    const meta = db.prepare("SELECT event_count, last_seq FROM sessions WHERE session_id = 'main'").get()
    assert.equal(Number(meta?.last_seq), 4, "last_seq is the last event's seq, not its array position")
    assert.equal(Number(meta?.event_count), 5, "the count is the slot high-water, so the corrupt slot is not hidden")
  } finally {
    db.close()
  }
})

test("a compaction's firstKeptSeq still points at the event it names after a skipped line", async () => {
  const { home } = await homeWith([record(0, "first"), "corrupt", record(2, "third"), record(3, "fourth")])
  const session = new Session("main", home)
  const compaction = session.appendCompaction({ summary: "kept from the third event", firstKeptSeq: 2 })
  assert.equal(compaction.seq, 4)
  assert.equal(compaction.type, "compaction")
  if (compaction.type === "compaction") assert.equal(compaction.data.firstKeptSeq, 2)

  const replayed = new Session("main", home).events()
  const compactionEvent = replayed.find(
    (event): event is Extract<SessionEvent, { type: "compaction" }> => event.type === "compaction",
  )
  assert.equal(compactionEvent?.data.firstKeptSeq, 2)
  assert.equal(
    replayed.some((event) => event.seq === 2),
    true,
    "the seq the summary points at names a real event, not a shifted position",
  )
})

test("a corrupt trailing line is repaired away so the next append takes its slot", async () => {
  const { home } = await homeWith([record(0, "first"), record(1, "second"), "torn tail without a newline"])
  const session = new Session("main", home)
  const events = session.events()
  assert.deepEqual(seqs(events), [0, 1])
  assert.equal(session.meta().lastSeq, 1)
  const appended = session.appendUserMessage("after the truncated line")
  assert.equal(appended.seq, 2, "the repair removed the corrupt slot, so append and replay agree on 2")
  assert.deepEqual(seqs(new Session("main", home).events()), [0, 1, 2])
})

test("eventsPage and meta honor stored seq when earlier slots were skipped", async () => {
  const { home } = await homeWith([record(0, "first"), "{corrupt", record(2, "third"), record(3, "fourth")])
  const session = new Session("main", home)
  const appended = session.appendUserMessage("fifth")
  assert.equal(appended.seq, 4)
  assert.equal(session.meta().lastSeq, 4)
  const cold = new Session("main", home).eventsPage(4, 10)
  assert.deepEqual(seqs(cold?.events ?? []), [4])
  session.events()
  const warm = session.eventsPage(4, 10)
  assert.deepEqual(seqs(warm?.events ?? []), [4])
})
