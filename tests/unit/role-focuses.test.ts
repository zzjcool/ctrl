import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { RoleError, createRoleService } from "../../src/focus/roles.ts"
import type { RoleService } from "../../src/focus/roles.ts"
import {
  ROLE_FOCUS_DEFAULT_LIMIT,
  ROLE_FOCUS_MAX_LIMIT,
  listRoleFocuses,
} from "../../src/focus/role-focuses.ts"
import type { RoleFocusItem, RoleFocusList } from "../../src/focus/role-focuses.ts"
import { ensureFocusArchiveTable, archiveSettledFocus, getArchivedFocus } from "../../src/memory/focus-archive.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  createActorFocus,
  updateActorFocusProgress,
  updateActorFocusState,
  updateActorFocusStatus,
} from "../../src/memory/focus-actor-ledger.ts"
import { createQuestion } from "../../src/memory/questions.ts"
import type { MemoryDb } from "../../src/memory/store-sqlite.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import type { Role } from "../../src/shared/role-types.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Fixture {
  home: string
  db: MemoryDb
  service: RoleService
  close(): void
}

function fixture(): Fixture {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-role-focuses-"))
  const config = resolveFocusPiConfig({ homeDir: home, env: {} })
  const db = openMemoryDb(":memory:")
  const service = createRoleService({ db, config })
  return {
    home,
    db,
    service,
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

type ActorInput = Parameters<typeof createActorFocus>[1]

function seed(
  h: Fixture,
  id: string,
  role: { id: string; name: string },
  overrides: Partial<ActorInput> = {},
): void {
  createActorFocus(h.db, {
    id,
    title: id,
    goal: `goal ${id}`,
    cwd: "/tmp",
    sessionDir: `/tmp/${id}`,
    roleId: role.id,
    roleName: role.name,
    ...overrides,
  })
}

function insertRow(db: MemoryDb, table: string, row: Record<string, string | number | null>): void {
  const columns = Object.keys(row)
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`).run(
    ...columns.map((column) => row[column]),
  )
}

function itemOf(list: RoleFocusList, id: string): RoleFocusItem {
  const found = list.items.find((item) => item.id === id)
  assert.ok(found !== undefined, `missing item ${id}`)
  return found
}

test("listRoleFocuses sorts live and archived rows by updatedAt then id and pages them", async () => {
  const h = fixture()
  try {
    const role = await h.service.createRole({ name: "alpha" })
    seed(h, "f-old", role, { now: "2026-01-01T00:00:01.000Z" })
    seed(h, "f-new", role, { now: "2026-01-01T00:00:03.000Z" })
    seed(h, "f-tie-b", role, { now: "2026-01-01T00:00:02.000Z" })
    seed(h, "f-tie-a", role, { now: "2026-01-01T00:00:02.000Z" })
    seed(h, "f-arch", role, { now: "2026-01-01T00:00:04.000Z" })
    updateActorFocusState(h.db, "f-arch", "done", { now: "2026-01-01T00:00:04.000Z" })
    const archived = archiveSettledFocus(h.db, { now: new Date("2026-02-01T00:00:00.000Z"), olderThanDays: 1 })
    assert.deepEqual(archived.archived, ["f-arch"])
    assert.equal(ROLE_FOCUS_DEFAULT_LIMIT, 20)
    assert.equal(ROLE_FOCUS_MAX_LIMIT, 100)
    const all = listRoleFocuses(h.db, role)
    assert.deepEqual(all.role, { id: role.id, name: role.name })
    assert.equal(all.limit, 20)
    assert.equal(all.offset, 0)
    assert.equal(all.total, 5)
    assert.equal(all.hasMore, false)
    assert.deepEqual(all.items.map((item) => item.id), ["f-arch", "f-new", "f-tie-a", "f-tie-b", "f-old"])
    const page = listRoleFocuses(h.db, role, { limit: 2, offset: 1 })
    assert.equal(page.total, 5)
    assert.equal(page.limit, 2)
    assert.equal(page.offset, 1)
    assert.equal(page.hasMore, true)
    assert.deepEqual(page.items.map((item) => item.id), ["f-new", "f-tie-a"])
    const tail = listRoleFocuses(h.db, role, { limit: 2, offset: 4 })
    assert.deepEqual(tail.items.map((item) => item.id), ["f-old"])
    assert.equal(tail.hasMore, false)
  } finally {
    h.close()
  }
})

test("listRoleFocuses clamps limit and offset and defaults to the documented window", async () => {
  const h = fixture()
  try {
    const role = await h.service.createRole({ name: "paged" })
    for (let index = 0; index < 30; index += 1) {
      const stamp = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
      insertRow(h.db, "focus", {
        id: `f-${String(index).padStart(2, "0")}`,
        title: `item ${index}`,
        text: "text",
        state: "open",
        updated_at: stamp,
        source: "focus_actor",
        actor_state: "active",
        actor_status: "idle",
        role_id: role.id,
        role_name: role.name,
      })
    }
    const defaulted = listRoleFocuses(h.db, role)
    assert.equal(defaulted.limit, ROLE_FOCUS_DEFAULT_LIMIT)
    assert.equal(defaulted.items.length, 20)
    assert.equal(defaulted.total, 30)
    assert.equal(defaulted.hasMore, true)
    const low = listRoleFocuses(h.db, role, { limit: 0, offset: -5 })
    assert.equal(low.limit, 1)
    assert.equal(low.offset, 0)
    assert.equal(low.items.length, 1)
    const negative = listRoleFocuses(h.db, role, { limit: -9 })
    assert.equal(negative.limit, 1)
    const high = listRoleFocuses(h.db, role, { limit: 1000 })
    assert.equal(high.limit, ROLE_FOCUS_MAX_LIMIT)
    assert.equal(high.items.length, 30)
    assert.equal(high.hasMore, false)
    const beyond = listRoleFocuses(h.db, role, { limit: 2, offset: 100 })
    assert.deepEqual(beyond.items, [])
    assert.equal(beyond.total, 30)
    assert.equal(beyond.offset, 100)
    assert.equal(beyond.hasMore, false)
  } finally {
    h.close()
  }
})

test("listRoleFocuses maps actor states and statuses to the role focus view states", async () => {
  const h = fixture()
  try {
    const role = await h.service.createRole({ name: "states" })
    seed(h, "f-doing", role)
    updateActorFocusStatus(h.db, "f-doing", "running")
    seed(h, "f-blocked", role)
    const blockedQuestion = createQuestion(h.db, { text: "need input", focusId: "f-blocked" })
    updateActorFocusState(h.db, "f-blocked", "waiting_human", {
      reason: "need input",
      blockedBy: [{ kind: "user", id: blockedQuestion.id, note: blockedQuestion.text }],
    })
    seed(h, "f-stopped", role, { actorState: "stopped" })
    seed(h, "f-queued", role, { actorState: "queued" })
    seed(h, "f-open", role)
    seed(h, "f-done", role)
    updateActorFocusState(h.db, "f-done", "done")
    seed(h, "f-dropped", role)
    updateActorFocusState(h.db, "f-dropped", "dropped", { reason: "not needed" })
    const list = listRoleFocuses(h.db, role)
    const doing = itemOf(list, "f-doing")
    assert.deepEqual([doing.state, doing.actorState, doing.actorStatus], ["doing", "active", "running"])
    const blocked = itemOf(list, "f-blocked")
    assert.deepEqual([blocked.state, blocked.actorState, blocked.actorStatus], ["blocked", "waiting_human", "idle"])
    const stopped = itemOf(list, "f-stopped")
    assert.deepEqual([stopped.state, stopped.actorState, stopped.actorStatus], ["stopped", "stopped", "idle"])
    const queued = itemOf(list, "f-queued")
    assert.deepEqual([queued.state, queued.actorState, queued.actorStatus], ["queued", "queued", "idle"])
    const open = itemOf(list, "f-open")
    assert.deepEqual([open.state, open.actorState, open.actorStatus], ["waiting", "active", "idle"])
    const done = itemOf(list, "f-done")
    assert.deepEqual([done.state, done.actorState, done.actorStatus], ["done", "done", "idle"])
    const dropped = itemOf(list, "f-dropped")
    assert.deepEqual([dropped.state, dropped.actorState, dropped.actorStatus], ["dropped", "dropped", "idle"])
  } finally {
    h.close()
  }
})

test("listRoleFocuses falls back to legacy state and idle status without actor_state", async () => {
  const h = fixture()
  try {
    const role = await h.service.createRole({ name: "legacy" })
    const rows = [
      ["f-legacy-blocked", "blocked", "blocked", "waiting_human"],
      ["f-legacy-review", "review", "blocked", "waiting_human"],
      ["f-legacy-queued", "queued", "queued", "queued"],
      ["f-legacy-done", "done", "done", "done"],
      ["f-legacy-doing", "doing", "waiting", "active"],
    ] as const
    for (const [id, legacyState] of rows) {
      insertRow(h.db, "focus", {
        id,
        title: id,
        text: "text",
        state: legacyState,
        updated_at: "2026-01-01T00:00:00.000Z",
        role_id: role.id,
        role_name: role.name,
        actor_state: null,
        actor_status: null,
        blocked_by: id === "f-legacy-blocked" || id === "f-legacy-review"
          ? JSON.stringify([{ kind: "user", id: `q-${id}`, note: "need input" }])
          : null,
      })
    }
    const list = listRoleFocuses(h.db, role)
    for (const [id, , expectedState, expectedActorState] of rows) {
      const item = itemOf(list, id)
      assert.equal(item.state, expectedState, id)
      assert.equal(item.actorState, expectedActorState, id)
      assert.equal(item.actorStatus, "idle", id)
    }
  } finally {
    h.close()
  }
})

test("listRoleFocuses matches renamed roles by id and falls back to role_name only without id", async () => {
  const h = fixture()
  try {
    const role = await h.service.createRole({ name: "before-rename" })
    const other = await h.service.createRole({ name: "other-role" })
    seed(h, "f-by-id", role, { roleName: "before-rename", now: "2026-01-01T00:00:01.000Z" })
    const renamed = await h.service.updateRole(role.id, { name: "after-rename" })
    assert.equal(renamed.name, "after-rename")
    seed(h, "f-by-name", renamed, {
      roleId: undefined,
      roleName: "after-rename",
      now: "2026-01-01T00:00:02.000Z",
    })
    insertRow(h.db, "focus", {
      id: "f-empty-id",
      title: "empty id fallback",
      text: "text",
      state: "open",
      updated_at: "2026-01-01T00:00:03.000Z",
      role_id: "",
      role_name: "after-rename",
    })
    seed(h, "f-other", other, { roleName: "after-rename", now: "2026-01-01T00:00:04.000Z" })
    seed(h, "f-no-role", renamed, { roleId: undefined, roleName: undefined, now: "2026-01-01T00:00:05.000Z" })
    const list = h.service.roleFocuses(role.id, { limit: 100 })
    assert.ok(list !== undefined)
    assert.deepEqual(list.role, { id: role.id, name: "after-rename" })
    assert.deepEqual(list.items.map((item) => item.id), ["f-empty-id", "f-by-name", "f-by-id"])
    assert.equal(list.total, 3)
    const byId = itemOf(list, "f-by-id")
    assert.equal(byId.roleId, role.id)
    assert.equal(byId.roleName, "before-rename")
    const byName = itemOf(list, "f-by-name")
    assert.equal(byName.roleId, role.id)
    assert.equal(byName.roleName, "after-rename")
    assert.equal(itemOf(list, "f-empty-id").roleId, role.id)
    assert.equal(list.items.some((item) => item.id === "f-other"), false)
    assert.equal(list.items.some((item) => item.id === "f-no-role"), false)
  } finally {
    h.close()
  }
})

test("listRoleFocuses excludes unrelated and role-less histories for every role", async () => {
  const h = fixture()
  try {
    const first = await h.service.createRole({ name: "first" })
    const second = await h.service.createRole({ name: "second" })
    seed(h, "f-first", first)
    seed(h, "f-second", second)
    seed(h, "f-nobody", first, { roleId: undefined, roleName: undefined })
    const firstList = listRoleFocuses(h.db, first)
    assert.deepEqual(firstList.items.map((item) => item.id), ["f-first"])
    assert.equal(firstList.total, 1)
    const secondList = listRoleFocuses(h.db, second)
    assert.deepEqual(secondList.items.map((item) => item.id), ["f-second"])
    assert.equal(secondList.total, 1)
  } finally {
    h.close()
  }
})

test("listRoleFocuses counts archived rows and getArchivedFocus reads only archived rows", async () => {
  const h = fixture()
  try {
    const role = await h.service.createRole({ name: "archive" })
    seed(h, "f-live", role)
    assert.deepEqual(listRoleFocuses(h.db, role).items.map((item) => item.id), ["f-live"])
    seed(h, "f-archived", role, { now: "2026-01-01T00:00:00.000Z" })
    updateActorFocusState(h.db, "f-archived", "done", { now: "2026-01-01T00:00:00.000Z" })
    const archived = archiveSettledFocus(h.db, { now: new Date("2026-02-01T00:00:00.000Z"), olderThanDays: 1 })
    assert.deepEqual(archived.archived, ["f-archived"])
    const stored = getArchivedFocus(h.db, "f-archived")
    assert.equal(stored?.id, "f-archived")
    assert.equal(stored?.state, "done")
    assert.equal(getArchivedFocus(h.db, "f-missing"), undefined)
    const list = listRoleFocuses(h.db, role)
    assert.deepEqual(list.items.map((item) => item.id).sort(), ["f-archived", "f-live"])
    assert.equal(list.total, 2)
    ensureFocusArchiveTable(h.db)
    insertRow(h.db, "focus_archive", {
      archived_at: "2026-02-02T00:00:00.000Z",
      id: "f-archived-role-name",
      title: "archived fallback",
      text: "text",
      state: "done",
      updated_at: "2026-03-01T00:00:00.000Z",
      role_id: null,
      role_name: role.name,
      actor_state: null,
      actor_status: null,
    })
    const withArchived = listRoleFocuses(h.db, role)
    assert.equal(withArchived.total, 3)
    assert.equal(itemOf(withArchived, "f-archived-role-name").state, "done")
    const empty = new DatabaseSync(":memory:")
    try {
      const missing = listRoleFocuses(empty, role)
      assert.deepEqual(missing.items, [])
      assert.equal(missing.total, 0)
      assert.equal(getArchivedFocus(empty, "f-anything"), undefined)
    } finally {
      empty.close()
    }
  } finally {
    h.close()
  }
})

test("listRoleFocuses builds title and summary fallbacks and truncates long deliverables", async () => {
  const h = fixture()
  try {
    const role = await h.service.createRole({ name: "fields" })
    insertRow(h.db, "focus", {
      id: "f-text-title",
      title: "   ",
      text: "\n\n  first line  \nsecond line",
      state: "open",
      updated_at: "2026-01-01T00:00:04.000Z",
      role_id: role.id,
      role_name: role.name,
      actor_state: "active",
      actor_status: "idle",
      stage_summary: "  stage   one\nline ",
      deliverable: "ignored deliverable",
      delivered_at: "2026-01-01T00:00:05.000Z",
    })
    insertRow(h.db, "focus", {
      id: "f-deliverable",
      title: null,
      text: "   \n ",
      state: "open",
      updated_at: "2026-01-01T00:00:03.000Z",
      role_id: role.id,
      role_name: role.name,
      actor_state: "active",
      actor_status: "idle",
      stage_summary: null,
      deliverable: `  ${"x".repeat(400)}  `,
    })
    insertRow(h.db, "focus", {
      id: "f-empty",
      title: null,
      text: null,
      state: "open",
      updated_at: "2026-01-01T00:00:02.000Z",
      role_id: role.id,
      role_name: role.name,
      actor_state: "active",
      actor_status: "idle",
      stage_summary: "   ",
      deliverable: null,
    })
    const list = listRoleFocuses(h.db, role)
    const textTitle = itemOf(list, "f-text-title")
    assert.equal(textTitle.title, "first line")
    assert.equal(textTitle.summary, "stage one line")
    assert.equal(textTitle.deliveredAt, "2026-01-01T00:00:05.000Z")
    const deliverable = itemOf(list, "f-deliverable")
    assert.equal(deliverable.title, "f-deliverable")
    assert.equal(deliverable.summary.length, 280)
    assert.equal(deliverable.summary, "x".repeat(280))
    assert.equal(Object.hasOwn(deliverable, "deliveredAt"), false)
    const empty = itemOf(list, "f-empty")
    assert.equal(empty.title, "f-empty")
    assert.equal(empty.summary, "")
  } finally {
    h.close()
  }
})

test("roleFocuses returns undefined when missing, keeps 503 without db, and hides sensitive role data", async () => {
  const h = fixture()
  try {
    const role = await h.service.createRole({
      name: "secret-role",
      systemPrompt: "TOP_SECRET_SYSTEM_PROMPT",
      description: "secret description",
    })
    seed(h, "f-sensitive", role, {
      title: "safe title",
      goal: "SECRET_GOAL_VALUE",
      roleSnapshot: role,
      now: "2026-01-01T00:00:01.000Z",
    })
    updateActorFocusProgress(h.db, "f-sensitive", { stageSummary: "safe progress", now: "2026-01-01T00:00:02.000Z" })
    h.db.prepare("UPDATE focus SET checks = ? WHERE id = ?").run(
      JSON.stringify([{ kind: "command", command: "echo SECRET_CHECK_VALUE" }]),
      "f-sensitive",
    )
    const list = h.service.roleFocuses(role.id)
    assert.ok(list !== undefined)
    assert.equal(list.items.length, 1)
    const item = list.items[0]
    assert.ok(item !== undefined)
    assert.deepEqual(Object.keys(item).sort(), [
      "actorState",
      "actorStatus",
      "id",
      "roleId",
      "roleName",
      "state",
      "summary",
      "title",
      "updatedAt",
    ])
    assert.equal(item.title, "safe title")
    assert.equal(item.summary, "safe progress")
    const serialized = JSON.stringify(list)
    assert.equal(serialized.includes("TOP_SECRET_SYSTEM_PROMPT"), false)
    assert.equal(serialized.includes("SECRET_GOAL_VALUE"), false)
    assert.equal(serialized.includes("SECRET_CHECK_VALUE"), false)
    assert.equal(serialized.includes("secret description"), false)
    assert.equal(serialized.includes("roleSnapshot"), false)
    assert.equal(serialized.includes("systemPrompt"), false)
    assert.equal(serialized.includes("checks"), false)
    assert.equal(serialized.includes("messages"), false)
    assert.equal(serialized.includes("goal"), false)
    assert.equal(h.service.roleFocuses("role-missing"), undefined)
    const config = resolveFocusPiConfig({ homeDir: h.home, env: {} })
    const broken = createRoleService({ db: undefined, config })
    assert.throws(
      () => broken.roleFocuses("role-x"),
      (error: unknown) => error instanceof RoleError && error.status === 503,
    )
  } finally {
    h.close()
  }
})

test("roleFocuses uses stored role identity when the referenced row is gone", async () => {
  const h = fixture()
  try {
    const role: Role = await h.service.createRole({ name: "gone-role" })
    seed(h, "f-gone", role)
    await h.service.deleteRole(role.id)
    const list = listRoleFocuses(h.db, role)
    assert.equal(list.total, 1)
    const item = list.items[0]
    assert.equal(item?.roleId, role.id)
    assert.equal(item?.roleName, "gone-role")
  } finally {
    h.close()
  }
})
