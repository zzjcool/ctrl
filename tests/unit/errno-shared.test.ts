import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { errnoStatus, statusWord } from "../../src/server/errno.ts"
import { staticErrnoStatus, staticStatusWord } from "../../src/server/http.ts"
import { errnoStatus as previewErrnoStatus, statusWord as previewStatusWord } from "../../src/server/preview-routes.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function errno(code: string): Error {
  return Object.assign(new Error(`${code}: simulated`), { code })
}

test("the static and preview routes answer from one errno table", () => {
  assert.equal(staticErrnoStatus, errnoStatus, "the static route reads the shared function, not a copy")
  assert.equal(staticStatusWord, statusWord, "the static route reads the shared word table")
  assert.equal(previewErrnoStatus, errnoStatus, "the preview route reads the shared function")
  assert.equal(previewStatusWord, statusWord, "the preview route reads the shared word table")
  const codes = [
    "ENOENT",
    "EACCES",
    "EPERM",
    "ELOOP",
    "ENOTDIR",
    "EIO",
    "ENAMETOOLONG",
    "EINVAL",
    "ERR_INVALID_ARG_VALUE",
  ]
  assert.deepEqual(
    codes.map((code) => staticErrnoStatus(errno(code))),
    codes.map((code) => previewErrnoStatus(errno(code))),
    "every errno maps to the same status on both routes",
  )
  assert.equal(errnoStatus(errno("ENAMETOOLONG")), 400)
  assert.equal(errnoStatus(errno("EINVAL")), 400)
  assert.equal(errnoStatus(errno("ERR_INVALID_ARG_VALUE")), 400)
})

test("only the shared module spells the errno table out", () => {
  const files = ["src/server/errno.ts", "src/server/http.ts", "src/server/preview-routes.ts"]
  const spelled = files.filter((file) => readFileSync(path.join(repoRoot, file), "utf8").includes("ENOTDIR: 400"))
  assert.deepEqual(spelled, ["src/server/errno.ts"], "one table, not two")
})
