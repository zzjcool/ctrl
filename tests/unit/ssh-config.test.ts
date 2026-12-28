import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  encryptedPrivateKey,
  importSshConfigIdentity,
  looksLikePrivateKey,
  MAX_SSH_CONFIG_TEXT_BYTES,
  parseSshConfigText,
  readSshConfig,
  SshConfigImportError,
  sshConfigHome,
  type SshConfigCandidate,
  type SshConfigInventory,
} from "../../src/machines/ssh-config.ts"

const OPENSSH_WORDS = ["OPENSSH", "PRIVATE", "KEY"]
const PKCS8_WORDS = ["ENCRYPTED", "PRIVATE", "KEY"]

function privateHeading(kind: "BEGIN" | "END", words: string[]): string {
  const dashes = "-".repeat(5)
  return `${dashes}${kind} ${words.join(" ")}${dashes}`
}

function fakeOpenSshKey(marker: string): string {
  return [
    privateHeading("BEGIN", OPENSSH_WORDS),
    marker,
    privateHeading("END", OPENSSH_WORDS),
    "",
  ].join("\n")
}

function encryptedPkcs8Key(marker = "ENCRYPTED_PAYLOAD_MARKER"): string {
  return [
    privateHeading("BEGIN", PKCS8_WORDS),
    marker,
    privateHeading("END", PKCS8_WORDS),
    "",
  ].join("\n")
}

function opensshKeyWithCipher(cipher: string): string {
  const magic = Buffer.from("openssh-key-v1\u0000", "utf8")
  const cipherBytes = Buffer.from(cipher, "utf8")
  const length = Buffer.alloc(4)
  length.writeUInt32BE(cipherBytes.length)
  const body = Buffer.concat([magic, length, cipherBytes, Buffer.from("\u0000\u0000\u0000\u0000", "utf8")])
  return [
    privateHeading("BEGIN", OPENSSH_WORDS),
    body.toString("base64"),
    privateHeading("END", OPENSSH_WORDS),
    "",
  ].join("\n")
}

function tempHome(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-ssh-config-home-"))
}

function withHome(run: (home: string) => void): void {
  const home = tempHome()
  chmodSync(home, 0o700)
  try {
    run(home)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function writeAt(base: string, relative: string, content: string, mode = 0o600): string {
  const target = path.join(base, relative)
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  writeFileSync(target, content, { mode })
  chmodSync(target, mode)
  return target
}

function writeConfig(home: string, lines: string[]): string {
  return writeAt(home, ".ssh/config", `${lines.join("\n")}\n`, 0o600)
}

function candidateByAlias(inventory: SshConfigInventory, alias: string): SshConfigCandidate {
  const candidate = inventory.candidates.find((entry) => entry.alias === alias)
  assert.ok(candidate, `candidate ${alias} should exist`)
  return candidate
}

function captureImportError(run: () => unknown): SshConfigImportError {
  try {
    run()
  } catch (error) {
    if (error instanceof SshConfigImportError) return error
    assert.fail(`unexpected error: ${String(error)}`)
  }
  assert.fail("expected SshConfigImportError")
}

function assertImportError(run: () => unknown, status: number, code: string): SshConfigImportError {
  const error = captureImportError(run)
  assert.equal(error.status, status)
  assert.equal(error.code, code)
  return error
}

function snapshot(file: string): { content: string; mode: number; mtimeMs: number; size: number } {
  const stat = statSync(file)
  return { content: readFileSync(file, "utf8"), mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs, size: stat.size }
}

function writeWildcardHostsConfig(home: string, markers: { proxy: string; local: string; localOnly: string }): void {
  writeConfig(home, [
    "Host web-*",
    "    User wild",
    "Host db?",
    "    User wild",
    "Host !skip",
    "    User wild",
    "",
    "Host real",
    "    HostName 127.0.0.1",
    "    User root",
    `    ProxyCommand touch ${markers.proxy}`,
    "    ProxyJump jump.example",
    `    LocalCommand touch ${markers.local}`,
    "    PermitLocalCommand yes",
    "",
    "Host local-only",
    "    HostName 127.0.0.1",
    "    User root",
    `    LocalCommand touch ${markers.localOnly}`,
    "",
    "Host after-match",
    "    HostName 127.0.0.1",
    "    User root",
    "",
    "Match host real",
    "    HostName 10.1.1.1",
    "    User ignored",
    "    IdentityFile ~/.ssh/missing_from_match",
    "",
    "Host clean",
    "    HostName 127.0.0.1",
    "    User root",
    "",
    "Host *",
    "    ServerAliveInterval 30",
  ])
}

function assertWildcardHostsConfig(home: string, markers: { proxy: string; local: string; localOnly: string }): void {
  const inventory = readSshConfig(home)
  assert.deepEqual(inventory.candidates.map((entry) => entry.alias).sort(), ["after-match", "clean", "local-only", "real"])
  assert.ok(inventory.warnings.some((entry) => entry.code === "match-ignored"))
  assert.ok(inventory.warnings.some((entry) => entry.code === "wildcard-host" && entry.detail === "web-*"))
  assert.ok(inventory.warnings.some((entry) => entry.code === "wildcard-host" && entry.detail === "*"))
  assert.ok(inventory.warnings.some((entry) => entry.code === "wildcard-host" && entry.detail === "db?"))
  assert.ok(inventory.warnings.some((entry) => entry.code === "wildcard-host" && entry.detail === "!skip"))

  const real = candidateByAlias(inventory, "real")
  assert.equal(real.supported, true)
  assert.deepEqual(real.proxy, { type: "command", command: `touch ${markers.proxy}` })
  assert.equal(real.unsupported.includes("ProxyCommand"), false)
  assert.equal(real.unsupported.includes("ProxyJump"), false)
  assert.ok(real.unsupported.includes("LocalCommand"))
  assert.equal(real.issues.includes("unsupported-transport"), false)
  assert.ok(real.issues.includes("unsupported-directive"))
  assert.equal(
    inventory.warnings.some(
      (entry) => entry.code === "unsupported-directive" && (entry.detail === "ProxyCommand" || entry.detail === "ProxyJump"),
    ),
    false,
  )
  assert.ok(inventory.warnings.some((entry) => entry.code === "unsupported-directive" && entry.detail === "LocalCommand"))
  assertImportError(
    () => importSshConfigIdentity({ homeDir: home, candidateId: real.id }),
    400,
    "SSH_CONFIG_IDENTITY_INDEX_INVALID",
  )

  const localOnly = candidateByAlias(inventory, "local-only")
  assert.equal(localOnly.supported, true)
  assert.equal(localOnly.host, "127.0.0.1")
  assert.equal(localOnly.user, "root")
  assert.ok(localOnly.unsupported.includes("LocalCommand"))

  const afterMatch = candidateByAlias(inventory, "after-match")
  assert.equal(afterMatch.host, "127.0.0.1")
  assert.equal(afterMatch.user, "root")
  assert.deepEqual(afterMatch.identityFiles, [])

  const clean = candidateByAlias(inventory, "clean")
  assert.equal(clean.host, "127.0.0.1")
  assert.equal(clean.user, "root")
  assert.equal(clean.supported, true)

  assert.equal(existsSync(markers.proxy), false)
  assert.equal(existsSync(markers.local), false)
  assert.equal(existsSync(markers.localOnly), false)
}

function setupImportSuccessStableIdentity(home: string): {
  candidate: SshConfigCandidate
  keyOneText: string
  keyTwoText: string
  keyOnePath: string
  keyTwoPath: string
  configPath: string
} {
  const keyOneText = fakeOpenSshKey("KEY_ONE_BODY_MARKER")
  const keyTwoText = fakeOpenSshKey("KEY_TWO_BODY_MARKER")
  const keyOnePath = writeAt(home, ".ssh/id_one", keyOneText, 0o600)
  const keyTwoPath = writeAt(home, ".ssh/id_two", keyTwoText, 0o600)
  const initialConfig = [
    "Host work-box",
    "    HostName 127.0.0.1",
    "    User root",
    "    Port 2222",
    "    IdentityFile ~/.ssh/id_one",
    "    IdentityFile ~/.ssh/id_two",
    "    IdentitiesOnly yes",
  ]
  const configPath = writeConfig(home, initialConfig)

  const first = readSshConfig(home)
  const candidate = candidateByAlias(first, "work-box")
  assert.match(candidate.id, /^sshcfg-[0-9a-f]{16}$/u)
  assert.equal(candidate.identitiesOnly, true)
  assert.equal(candidate.supported, true)
  assert.deepEqual(candidate.issues, [])
  assert.deepEqual(candidate.identityFiles.map((entry) => entry.basename), ["id_one", "id_two"])
  assert.deepEqual(candidate.identityFiles.map((entry) => entry.index), [0, 1])

  const second = readSshConfig(home)
  assert.equal(candidateByAlias(second, "work-box").id, candidate.id)

  writeConfig(home, [
    "Host work-box",
    "    HostName 127.0.0.2",
    "    User root",
    "    Port 2222",
    "    IdentityFile ~/.ssh/id_one",
    "    IdentityFile ~/.ssh/id_two",
    "    IdentitiesOnly yes",
    "",
    "Host another-box",
    "    HostName 127.0.0.3",
    "    User root",
  ])
  const changed = readSshConfig(home)
  const changedWork = candidateByAlias(changed, "work-box")
  assert.equal(changedWork.id, candidate.id)
  assert.equal(changedWork.host, "127.0.0.2")
  assert.notEqual(candidateByAlias(changed, "another-box").id, candidate.id)
  return { candidate, keyOneText, keyTwoText, keyOnePath, keyTwoPath, configPath }
}

function assertImportSuccessSelections(
  home: string,
  fixture: {
    candidate: SshConfigCandidate
    keyOneText: string
    keyTwoText: string
    keyOnePath: string
    keyTwoPath: string
    configPath: string
  },
): void {
  const { candidate, keyOneText, keyTwoText, keyOnePath, keyTwoPath, configPath } = fixture
  const keyOneBefore = snapshot(keyOnePath)
  const keyTwoBefore = snapshot(keyTwoPath)
  const configBefore = snapshot(configPath)

  const importedDefault = importSshConfigIdentity({ homeDir: home, candidateId: candidate.id })
  assert.equal(importedDefault.alias, "work-box")
  assert.equal(importedDefault.privateKey, keyOneText)
  assert.equal(importedDefault.identityFile.index, 0)
  assert.equal(importedDefault.identityFile.path, keyOnePath)
  assert.equal(importedDefault.identityFile.displayPath, "~/.ssh/id_one")
  assert.equal(importedDefault.identityFile.basename, "id_one")

  const importedSecond = importSshConfigIdentity({ homeDir: home, candidateId: candidate.id, identityFileIndex: 1 })
  assert.equal(importedSecond.privateKey, keyTwoText)
  assert.equal(importedSecond.identityFile.index, 1)
  assert.equal(importedSecond.identityFile.basename, "id_two")

  assertImportError(
    () => importSshConfigIdentity({ homeDir: home, candidateId: candidate.id, identityFileIndex: 2 }),
    400,
    "SSH_CONFIG_IDENTITY_INDEX_INVALID",
  )
  assertImportError(
    () => importSshConfigIdentity({ homeDir: home, candidateId: candidate.id, identityFileIndex: -1 }),
    400,
    "SSH_CONFIG_IDENTITY_INDEX_INVALID",
  )
  assertImportError(
    () => importSshConfigIdentity({ homeDir: home, candidateId: "sshcfg-0000000000000000" }),
    404,
    "SSH_CONFIG_CANDIDATE_NOT_FOUND",
  )

  assert.deepEqual(snapshot(keyOnePath), keyOneBefore)
  assert.deepEqual(snapshot(keyTwoPath), keyTwoBefore)
  assert.deepEqual(snapshot(configPath), configBefore)
}

test("parses multiple hosts, aliases, quoting, key=value, comments and case-insensitive directives", () => {
  withHome((home) => {
    for (const name of ["id_alpha", "id_beta", "id_gamma", "id_delta"]) {
      writeAt(home, `.ssh/${name}`, fakeOpenSshKey(`BODY_${name}`), 0o600)
    }
    writeConfig(home, [
      "# leading comment",
      "Host alpha beta",
      '    HostName "127.0.0.1" # inline comment',
      "    User = alice",
      "    Port=2222",
      '    IdentityFile "~/.ssh/id_alpha"',
      "    IdentityFile ~/.ssh/id_beta ~/.ssh/id_gamma",
      "    IdentitiesOnly = YeS",
      "",
      "Host alpha",
      "    HostName 10.9.9.9",
      "    User bob",
      "    Port 9999",
      "    IdentityFile ~/.ssh/id_delta",
      "",
      "Host gamma",
      "    HOSTNAME 10.0.0.3",
      "    USER carol",
      "    PORT 2300",
      "    IDENTITYFILE ~/.ssh/id_gamma",
      "",
      "Host fallback",
      "    HostName example.internal",
    ])

    const inventory = readSshConfig(home)
    assert.equal(inventory.source.exists, true)
    assert.equal(inventory.source.readable, true)
    assert.equal(inventory.source.errorCode, undefined)
    assert.equal(inventory.source.displayPath, "~/.ssh/config")
    assert.deepEqual(inventory.candidates.map((entry) => entry.alias).sort(), ["alpha", "beta", "fallback", "gamma"])

    const alpha = candidateByAlias(inventory, "alpha")
    assert.equal(alpha.host, "127.0.0.1")
    assert.equal(alpha.user, "alice")
    assert.equal(alpha.port, 2222)
    assert.equal(alpha.identitiesOnly, true)
    assert.equal(alpha.auth, "key")
    assert.equal(alpha.supported, true)
    assert.deepEqual(alpha.issues, [])
    assert.deepEqual(alpha.identityFiles.map((entry) => entry.basename), ["id_alpha", "id_beta", "id_gamma", "id_delta"])
    assert.deepEqual(alpha.identityFiles.map((entry) => entry.index), [0, 1, 2, 3])
    assert.equal(alpha.identityFiles[0]?.displayPath, "~/.ssh/id_alpha")
    assert.equal(alpha.identityFiles[0]?.path, path.join(home, ".ssh", "id_alpha"))
    assert.ok(alpha.identityFiles.every((entry) => entry.exists && entry.regularFile && entry.readable && entry.modeOk))

    const beta = candidateByAlias(inventory, "beta")
    assert.equal(beta.host, "127.0.0.1")
    assert.equal(beta.user, "alice")
    assert.equal(beta.port, 2222)
    assert.equal(beta.identitiesOnly, true)
    assert.deepEqual(beta.identityFiles.map((entry) => entry.basename), ["id_alpha", "id_beta", "id_gamma"])

    const gamma = candidateByAlias(inventory, "gamma")
    assert.equal(gamma.host, "10.0.0.3")
    assert.equal(gamma.user, "carol")
    assert.equal(gamma.port, 2300)
    assert.equal(gamma.identitiesOnly, false)
    assert.deepEqual(gamma.identityFiles.map((entry) => entry.basename), ["id_gamma"])

    const fallback = candidateByAlias(inventory, "fallback")
    assert.equal(fallback.host, "example.internal")
    assert.equal(fallback.port, 22)
    assert.equal(fallback.user, "")
    assert.equal(fallback.auth, "agent")
    assert.ok(fallback.issues.includes("user-missing"))
  })
})

test("skips wildcard hosts, ignores Match blocks, and parses ProxyCommand/ProxyJump without executing commands", () => {
  withHome((home) => {
    const markers = {
      proxy: path.join(home, "proxy-executed"),
      local: path.join(home, "local-executed"),
      localOnly: path.join(home, "local-only-executed"),
    }
    writeWildcardHostsConfig(home, markers)
    assertWildcardHostsConfig(home, markers)
  })
})

test("parses ProxyJump-only hosts into jump proxies", () => {
  const inventory = parseSshConfigText([
    "Host jump-only",
    "    HostName 10.0.0.10",
    "    User root",
    "    ProxyJump bastion",
  ].join("\n"))
  const candidate = candidateByAlias(inventory, "jump-only")
  assert.equal(candidate.supported, true)
  assert.deepEqual(candidate.proxy, { type: "jump", jump: "bastion" })
  assert.deepEqual(candidate.unsupported, [])
  assert.equal(candidate.issues.includes("proxy-invalid"), false)
  assert.equal(candidate.issues.includes("unsupported-transport"), false)
  assert.equal(
    inventory.warnings.some(
      (entry) => entry.code === "unsupported-directive" && (entry.detail === "ProxyCommand" || entry.detail === "ProxyJump"),
    ),
    false,
  )
})

test("uses the first ProxyCommand or ProxyJump directive in OpenSSH order", () => {
  const inventory = parseSshConfigText([
    "Host command-first",
    "    HostName 10.0.0.11",
    "    User root",
    "    ProxyCommand ssh -W %h:%p bastion",
    "    ProxyJump jump.example",
    "",
    "Host jump-first",
    "    HostName 10.0.0.12",
    "    User root",
    "    ProxyJump bastion",
    "    ProxyCommand touch /tmp/never",
  ].join("\n"))
  const commandFirst = candidateByAlias(inventory, "command-first")
  assert.equal(commandFirst.supported, true)
  assert.deepEqual(commandFirst.proxy, { type: "command", command: "ssh -W %h:%p bastion" })
  const jumpFirst = candidateByAlias(inventory, "jump-first")
  assert.equal(jumpFirst.supported, true)
  assert.deepEqual(jumpFirst.proxy, { type: "jump", jump: "bastion" })
  assert.equal(
    inventory.warnings.some(
      (entry) => entry.code === "unsupported-directive" && (entry.detail === "ProxyCommand" || entry.detail === "ProxyJump"),
    ),
    false,
  )
})

test("treats ProxyCommand none and ProxyJump none as disabled proxy slots", () => {
  const inventory = parseSshConfigText([
    "Host command-none",
    "    HostName 10.0.0.13",
    "    User root",
    "    ProxyCommand none",
    "",
    "Host jump-none",
    "    HostName 10.0.0.14",
    "    User root",
    "    ProxyJump none",
    "",
    "Host consumed-command",
    "    HostName 10.0.0.15",
    "    User root",
    "    ProxyCommand none",
    "    ProxyJump bastion",
    "",
    "Host consumed-jump",
    "    HostName 10.0.0.16",
    "    User root",
    "    ProxyJump none",
    "    ProxyCommand touch /tmp/never",
  ].join("\n"))
  for (const alias of ["command-none", "jump-none", "consumed-command", "consumed-jump"]) {
    const candidate = candidateByAlias(inventory, alias)
    assert.equal(candidate.supported, true)
    assert.equal(candidate.proxy, undefined)
    assert.deepEqual(candidate.unsupported, [])
    assert.equal(candidate.issues.includes("proxy-invalid"), false)
  }
  assert.equal(existsSync("/tmp/never"), false)
})

test("ProxyUseFdpass yes blocks as unsupported transport while no is ignored", () => {
  withHome((home) => {
    writeConfig(home, [
      "Host fdpass-yes",
      "    HostName 10.0.0.17",
      "    User root",
      "    ProxyUseFdpass yes",
      "",
      "Host fdpass-no",
      "    HostName 10.0.0.18",
      "    User root",
      "    ProxyUseFdpass no",
      "",
      "Host fdpass-on",
      "    HostName 10.0.0.19",
      "    User root",
      "    ProxyUseFdpass on",
    ])
    const inventory = readSshConfig(home)
    const yes = candidateByAlias(inventory, "fdpass-yes")
    assert.equal(yes.supported, false)
    assert.ok(yes.unsupported.includes("ProxyUseFdpass"))
    assert.ok(yes.issues.includes("unsupported-transport"))
    assert.ok(yes.issues.includes("unsupported-directive"))
    assert.ok(inventory.warnings.some((entry) => entry.code === "unsupported-directive" && entry.detail === "ProxyUseFdpass"))
    assertImportError(
      () => importSshConfigIdentity({ homeDir: home, candidateId: yes.id }),
      400,
      "SSH_CONFIG_UNSUPPORTED",
    )
    const no = candidateByAlias(inventory, "fdpass-no")
    assert.equal(no.supported, true)
    assert.deepEqual(no.unsupported, [])
    assert.equal(no.issues.includes("unsupported-transport"), false)
    const on = candidateByAlias(inventory, "fdpass-on")
    assert.equal(on.supported, false)
    assert.ok(on.unsupported.includes("ProxyUseFdpass"))
  })
})

test("parses quoted ProxyCommand values and commands with arguments intact", () => {
  const inventory = parseSshConfigText([
    "Host quoted-proxy",
    "    HostName 10.0.0.20",
    "    User root",
    '    ProxyCommand "ssh -W %h:%p bastion.example"',
    "",
    "Host args-proxy",
    "    HostName 10.0.0.21",
    "    User root",
    "    ProxyCommand ssh -o BatchMode=yes -W %h:%p jump@bastion.example",
  ].join("\n"))
  const quoted = candidateByAlias(inventory, "quoted-proxy")
  assert.equal(quoted.supported, true)
  assert.deepEqual(quoted.proxy, { type: "command", command: "ssh -W %h:%p bastion.example" })
  const args = candidateByAlias(inventory, "args-proxy")
  assert.equal(args.supported, true)
  assert.deepEqual(args.proxy, { type: "command", command: "ssh -o BatchMode=yes -W %h:%p jump@bastion.example" })
})

test("marks invalid ProxyCommand and ProxyJump values with proxy-invalid and unsupported", () => {
  const longCommand = `ssh ${"x".repeat(2050)}`
  const longJump = `bastion-${"x".repeat(520)}`
  const inventory = parseSshConfigText([
    "Host bad-command",
    "    HostName 10.0.0.22",
    "    User root",
    `    ProxyCommand ${longCommand}`,
    "",
    "Host bad-jump",
    "    HostName 10.0.0.23",
    "    User root",
    "    ProxyJump bad host",
    "",
    "Host bad-hop",
    "    HostName 10.0.0.24",
    "    User root",
    "    ProxyJump bastion:99999",
    "",
    "Host bad-long-jump",
    "    HostName 10.0.0.25",
    "    User root",
    `    ProxyJump ${longJump}`,
  ].join("\n"))
  for (const alias of ["bad-command", "bad-jump", "bad-hop", "bad-long-jump"]) {
    const candidate = candidateByAlias(inventory, alias)
    assert.equal(candidate.supported, false)
    assert.ok(candidate.issues.includes("proxy-invalid"))
    assert.equal(candidate.proxy, undefined)
    assert.deepEqual(candidate.unsupported, [])
  }
})

test("supports relative, tilde, absolute and glob Includes inside ~/.ssh with nesting and missing warnings", () => {
  withHome((home) => {
    const absInclude = path.join(home, ".ssh", "conf.d", "abs.conf")
    writeConfig(home, [
      "Include config.d/*",
      "Include ~/.ssh/conf.d/extra.conf",
      `Include ${absInclude}`,
      "Include nested/one.conf",
      "Include missing.conf",
      "",
      "Host main",
      "    HostName 127.0.0.1",
      "    User root",
    ])
    writeAt(home, ".ssh/config.d/01-first.conf", "Host glob-one\n    HostName 127.0.0.1\n    User root\n")
    writeAt(home, ".ssh/config.d/02-second.conf", "Host glob-two\n    HostName 10.0.0.2\n    User ops\n")
    writeAt(home, ".ssh/conf.d/extra.conf", "Host home-tilde\n    HostName 10.0.0.3\n    User ops\n")
    writeAt(home, ".ssh/conf.d/abs.conf", "Host absolute-box\n    HostName 10.0.0.4\n    User ops\n")
    writeAt(home, ".ssh/nested/one.conf", "Host nested-one\n    HostName 127.0.0.1\n    User root\nInclude nested/deep.conf\n")
    writeAt(home, ".ssh/nested/deep.conf", "Host nested-box\n    HostName 127.0.0.1\n    User root\n")

    const inventory = readSshConfig(home)
    assert.deepEqual(
      inventory.candidates.map((entry) => entry.alias).sort(),
      ["absolute-box", "glob-one", "glob-two", "home-tilde", "main", "nested-box", "nested-one"],
    )
    assert.ok(inventory.candidates.every((entry) => entry.supported))
    assert.ok(inventory.warnings.some((entry) => entry.code === "include-missing" && entry.detail === "~/.ssh/missing.conf"))
    assert.equal(inventory.warnings.some((entry) => entry.code === "include-denied"), false)
  })
})

test("rejects out-of-bounds Includes including traversal, /etc/passwd, home escapes and symlinks without leaking contents", () => {
  const outsideDir = mkdtempSync(path.join(tmpdir(), "ctrl-ssh-config-outside-"))
  try {
    const outsideFile = path.join(outsideDir, "outside.conf")
    writeFileSync(
      outsideFile,
      "Host OUTSIDE_SECRET_ALIAS\n    HostName 10.66.66.66\n    User outside\n# OUTSIDE_SECRET_MARKER\n",
      { mode: 0o600 },
    )
    withHome((home) => {
      writeAt(
        home,
        "outside.conf",
        "Host HOME_OUTSIDE_SECRET\n    HostName 10.77.77.77\n    User homeoutside\n# HOME_OUTSIDE_MARKER\n",
      )
      mkdirSync(path.join(home, ".ssh"), { recursive: true, mode: 0o700 })
      symlinkSync(outsideFile, path.join(home, ".ssh", "escape.conf"))
      writeConfig(home, [
        "Include ../outside.conf",
        "Include ~/.ssh/../outside.conf",
        "Include /etc/passwd",
        "Include ~/outside.conf",
        "Include escape.conf",
        "Include config.d/../../../etc/passwd",
        "",
        "Host inside-real",
        "    HostName 127.0.0.1",
        "    User root",
      ])

      const inventory = readSshConfig(home)
      assert.equal(inventory.source.readable, true)
      assert.deepEqual(inventory.candidates.map((entry) => entry.alias), ["inside-real"])
      const denied = inventory.warnings.filter((entry) => entry.code === "include-denied")
      assert.equal(denied.length, 6)
      assert.ok(denied.some((entry) => entry.detail === "../outside.conf"))
      assert.ok(denied.some((entry) => entry.detail === "~/.ssh/../outside.conf"))
      assert.ok(denied.some((entry) => entry.detail === "/etc/passwd"))
      assert.ok(denied.some((entry) => entry.detail === "~/outside.conf"))
      assert.ok(denied.some((entry) => entry.detail === "~/.ssh/escape.conf"))
      assert.ok(denied.some((entry) => entry.detail === "config.d/../../../etc/passwd"))

      const serialized = JSON.stringify(inventory)
      assert.equal(serialized.includes("OUTSIDE_SECRET_ALIAS"), false)
      assert.equal(serialized.includes("OUTSIDE_SECRET_MARKER"), false)
      assert.equal(serialized.includes("HOME_OUTSIDE_SECRET"), false)
      assert.equal(serialized.includes("HOME_OUTSIDE_MARKER"), false)
      assert.equal(serialized.includes("root:x:"), false)
      assert.equal(serialized.includes("/bin/bash"), false)
    })
  } finally {
    rmSync(outsideDir, { recursive: true, force: true })
  }
})

test("warns and skips cyclic Includes and Includes beyond the depth limit", () => {
  withHome((home) => {
    writeConfig(home, ["Include cycle-a.conf", "", "Host root-cycle", "    HostName 127.0.0.1", "    User root"])
    writeAt(
      home,
      ".ssh/cycle-a.conf",
      "Host cycle-a\n    HostName 127.0.0.1\n    User root\nInclude cycle-b.conf\n",
    )
    writeAt(
      home,
      ".ssh/cycle-b.conf",
      "Host cycle-b\n    HostName 127.0.0.1\n    User root\nInclude cycle-a.conf\n",
    )

    const cyclic = readSshConfig(home)
    assert.deepEqual(cyclic.candidates.map((entry) => entry.alias).sort(), ["cycle-a", "cycle-b", "root-cycle"])
    assert.equal(cyclic.warnings.some((entry) => entry.code === "include-cycle" && entry.detail === "~/.ssh/cycle-a.conf"), true)
  })

  withHome((home) => {
    writeConfig(home, ["Include depth-1.conf"])
    for (let index = 1; index <= 10; index += 1) {
      const lines = []
      if (index < 10) lines.push(`Include depth-${index + 1}.conf`)
      lines.push(`Host depth-${index}`, "    HostName 127.0.0.1", "    User root")
      writeAt(home, `.ssh/depth-${index}.conf`, `${lines.join("\n")}\n`)
    }

    const inventory = readSshConfig(home)
    const aliases = inventory.candidates.map((entry) => entry.alias).sort()
    assert.deepEqual(aliases, [
      "depth-1",
      "depth-2",
      "depth-3",
      "depth-4",
      "depth-5",
      "depth-6",
      "depth-7",
      "depth-8",
    ])
    assert.ok(inventory.warnings.some((entry) => entry.code === "include-too-deep" && entry.detail === "depth-9.conf"))
  })
})

test("reports missing, non-file, too-large and unreadable root config states", () => {
  withHome((home) => {
    const missing = readSshConfig(home)
    assert.equal(missing.source.exists, false)
    assert.equal(missing.source.readable, false)
    assert.equal(missing.source.errorCode, "not-found")
    assert.deepEqual(missing.candidates, [])
  })

  withHome((home) => {
    writeAt(home, ".ssh", "not a directory", 0o600)
    const blocked = readSshConfig(home)
    assert.equal(blocked.source.exists, false)
    assert.equal(blocked.source.readable, false)
    assert.equal(blocked.source.errorCode, "not-found")
  })

  withHome((home) => {
    mkdirSync(path.join(home, ".ssh", "config"), { recursive: true, mode: 0o700 })
    const directory = readSshConfig(home)
    assert.equal(directory.source.exists, true)
    assert.equal(directory.source.readable, false)
    assert.equal(directory.source.errorCode, "not-file")
    assert.deepEqual(directory.candidates, [])
  })

  withHome((home) => {
    writeAt(home, ".ssh/config", "x".repeat(256 * 1024 + 16), 0o600)
    const large = readSshConfig(home)
    assert.equal(large.source.exists, true)
    assert.equal(large.source.readable, false)
    assert.equal(large.source.errorCode, "too-large")
  })

  withHome((home) => {
    mkdirSync(path.join(home, ".ssh"), { recursive: true, mode: 0o700 })
    symlinkSync("config", path.join(home, ".ssh", "config"))
    const loop = readSshConfig(home)
    assert.equal(loop.source.exists, false)
    assert.equal(loop.source.readable, false)
    assert.equal(loop.source.errorCode, "unreadable")
  })

  assert.equal(sshConfigHome({ HOME: " /tmp/ctrl-ssh-home-example " }), path.resolve("/tmp/ctrl-ssh-home-example"))
  assert.equal(sshConfigHome({ HOME: "   " }), path.resolve(homedir()))
})

test("inventory summaries never contain key material or config comments and never modify key or config", () => {
  withHome((home) => {
    const keyPath = writeAt(home, ".ssh/id_secret", fakeOpenSshKey("SECRET_KEY_BODY_MARKER"), 0o600)
    const configPath = writeConfig(home, [
      "# SECRET_CONFIG_COMMENT_MARKER",
      "Host safe-box",
      '    HostName "127.0.0.1"',
      "    User root",
      '    IdentityFile "~/.ssh/id_secret"',
    ])
    const keyBefore = snapshot(keyPath)
    const configBefore = snapshot(configPath)

    const inventory = readSshConfig(home)
    const candidate = candidateByAlias(inventory, "safe-box")
    assert.equal(candidate.identityFiles[0]?.exists, true)
    assert.equal(candidate.identityFiles[0]?.modeOk, true)
    const serialized = JSON.stringify(inventory)
    assert.equal(serialized.includes("SECRET_KEY_BODY_MARKER"), false)
    assert.equal(serialized.includes("SECRET_CONFIG_COMMENT_MARKER"), false)
    assert.equal(serialized.includes("privateKey"), false)

    const second = readSshConfig(home)
    assert.equal(second.candidates[0]?.id, candidate.id)
    assert.deepEqual(snapshot(keyPath), keyBefore)
    assert.deepEqual(snapshot(configPath), configBefore)
  })
})

test("import rejects identity files with overly open permissions", () => {
  withHome((home) => {
    writeAt(home, ".ssh/id_perm", fakeOpenSshKey("PERMISSION_KEY_MARKER"), 0o644)
    writeConfig(home, [
      "Host perm-box",
      "    HostName 127.0.0.1",
      "    User root",
      "    IdentityFile ~/.ssh/id_perm",
    ])

    const inventory = readSshConfig(home)
    const candidate = candidateByAlias(inventory, "perm-box")
    assert.equal(candidate.identityFiles[0]?.exists, true)
    assert.equal(candidate.identityFiles[0]?.modeOk, false)
    assert.ok(candidate.issues.includes("identity-file-permissions"))

    const error = assertImportError(
      () => importSshConfigIdentity({ homeDir: home, candidateId: candidate.id }),
      400,
      "SSH_CONFIG_IDENTITY_PERMISSIONS",
    )
    assert.equal(error.message.includes("PERMISSION_KEY_MARKER"), false)
    assert.equal(error.message.includes("chmod 600"), true)
  })
})

test("import rejects missing, non-file and non-private-key identity files", () => {
  withHome((home) => {
    mkdirSync(path.join(home, ".ssh", "key_dir"), { recursive: true, mode: 0o700 })
    writeAt(home, ".ssh/not_a_key", "just some text\n", 0o600)
    writeConfig(home, [
      "Host missing-box",
      "    HostName 127.0.0.1",
      "    User root",
      "    IdentityFile ~/.ssh/missing_key",
      "",
      "Host directory-box",
      "    HostName 127.0.0.1",
      "    User root",
      "    IdentityFile ~/.ssh/key_dir",
      "",
      "Host text-box",
      "    HostName 127.0.0.1",
      "    User root",
      "    IdentityFile ~/.ssh/not_a_key",
    ])

    const inventory = readSshConfig(home)
    const missing = candidateByAlias(inventory, "missing-box")
    assert.equal(missing.identityFiles[0]?.exists, false)
    assert.equal(missing.identityFiles[0]?.regularFile, false)
    assert.ok(missing.issues.includes("identity-file-missing"))
    assertImportError(
      () => importSshConfigIdentity({ homeDir: home, candidateId: missing.id }),
      400,
      "SSH_CONFIG_IDENTITY_MISSING",
    )

    const directory = candidateByAlias(inventory, "directory-box")
    assert.equal(directory.identityFiles[0]?.exists, true)
    assert.equal(directory.identityFiles[0]?.regularFile, false)
    assert.ok(directory.issues.includes("identity-file-invalid"))
    assertImportError(
      () => importSshConfigIdentity({ homeDir: home, candidateId: directory.id }),
      400,
      "SSH_CONFIG_IDENTITY_UNREADABLE",
    )

    const text = candidateByAlias(inventory, "text-box")
    assert.equal(text.identityFiles[0]?.regularFile, true)
    assert.equal(text.identityFiles[0]?.modeOk, true)
    assertImportError(
      () => importSshConfigIdentity({ homeDir: home, candidateId: text.id }),
      400,
      "SSH_CONFIG_IDENTITY_NOT_KEY",
    )
  })
})

test("import rejects PKCS8 and OpenSSH encrypted keys while accepting cipher none", () => {
  assert.equal(encryptedPrivateKey(encryptedPkcs8Key()), true)
  assert.equal(encryptedPrivateKey(opensshKeyWithCipher("aes256-ctr")), true)
  assert.equal(encryptedPrivateKey(opensshKeyWithCipher("none")), false)
  assert.equal(encryptedPrivateKey(fakeOpenSshKey("PLAIN_BODY")), false)
  assert.equal(looksLikePrivateKey(fakeOpenSshKey("PLAIN_BODY")), true)

  withHome((home) => {
    writeAt(home, ".ssh/id_pkcs8", encryptedPkcs8Key("PKCS8_SECRET_PAYLOAD"), 0o600)
    writeAt(home, ".ssh/id_openssh", opensshKeyWithCipher("aes256-ctr"), 0o600)
    writeConfig(home, [
      "Host pkcs8-box",
      "    HostName 127.0.0.1",
      "    User root",
      "    IdentityFile ~/.ssh/id_pkcs8",
      "",
      "Host openssh-box",
      "    HostName 127.0.0.1",
      "    User root",
      "    IdentityFile ~/.ssh/id_openssh",
    ])

    const inventory = readSshConfig(home)
    const pkcs8 = candidateByAlias(inventory, "pkcs8-box")
    assert.equal(pkcs8.supported, true)
    assert.equal(pkcs8.identityFiles[0]?.modeOk, true)
    const pkcs8Error = assertImportError(
      () => importSshConfigIdentity({ homeDir: home, candidateId: pkcs8.id }),
      400,
      "SSH_CONFIG_IDENTITY_ENCRYPTED",
    )
    assert.equal(pkcs8Error.message.includes("PKCS8_SECRET_PAYLOAD"), false)

    const openssh = candidateByAlias(inventory, "openssh-box")
    assert.equal(openssh.supported, true)
    assert.equal(openssh.identityFiles[0]?.modeOk, true)
    assertImportError(
      () => importSshConfigIdentity({ homeDir: home, candidateId: openssh.id }),
      400,
      "SSH_CONFIG_IDENTITY_ENCRYPTED",
    )
  })
})

test("import succeeds for a 0600 key, selects identity index, keeps stable ids and leaves files untouched", () => {
  withHome((home) => {
    const fixture = setupImportSuccessStableIdentity(home)
    assertImportSuccessSelections(home, fixture)
  })

  withHome((home) => {
    assertImportError(
      () => importSshConfigIdentity({ homeDir: home, candidateId: "sshcfg-0000000000000000" }),
      404,
      "SSH_CONFIG_UNAVAILABLE",
    )
  })
})

test("parseSshConfigText parses submitted text with server-compatible fields, warnings and client identities", () => {
  const text = [
    "# SECRET_CONFIG_COMMENT_MARKER",
    "Host alpha beta",
    '    HostName "127.0.0.1" # inline',
    "    User = alice",
    "    Port=2222",
    '    IdentityFile "~/.ssh/id_alpha"',
    "    IdentityFile C:\\keys\\id_win",
    "    IdentityFile /Users/client/.ssh/id_abs",
    "    IdentitiesOnly = YeS",
    "",
    "Host web-*",
    "    User wild",
    "Host !skip",
    "    User wild",
    "",
    "Host proxy-box",
    "    HostName 10.0.0.5",
    "    User root",
    "    ProxyCommand touch /tmp/should-not-run",
    "    ProxyJump jump.example",
    "    LocalCommand echo hi",
    "Match host alpha",
    "    HostName 10.9.9.9",
    "    User ignored",
    "    IdentityFile ~/.ssh/from_match",
  ].join("\n")
  const inventory = parseSshConfigText(text)
  assert.equal(inventory.source.kind, "file")
  assert.equal(inventory.source.path, "")
  assert.equal(inventory.source.displayPath, "")
  assert.equal(inventory.source.exists, true)
  assert.equal(inventory.source.readable, true)
  assert.deepEqual(inventory.candidates.map((entry) => entry.alias).sort(), ["alpha", "beta", "proxy-box"])
  const alpha = candidateByAlias(inventory, "alpha")
  assert.equal(alpha.host, "127.0.0.1")
  assert.equal(alpha.user, "alice")
  assert.equal(alpha.port, 2222)
  assert.equal(alpha.name, "alpha")
  assert.equal(alpha.auth, "key")
  assert.equal(alpha.identitiesOnly, true)
  assert.equal(alpha.supported, true)
  assert.equal(alpha.clientOnly, true)
  assert.match(alpha.id, /^sshcfg-local-[0-9a-f]{16}$/u)
  assert.ok(alpha.issues.includes("identity-file-client"))
  assert.equal(alpha.issues.includes("identity-file-missing"), false)
  assert.deepEqual(alpha.identityFiles.map((entry) => entry.basename), ["id_alpha", "id_win", "id_abs"])
  assert.deepEqual(alpha.identityFiles.map((entry) => entry.path), ["", "", ""])
  assert.deepEqual(alpha.identityFiles.map((entry) => entry.displayPath), ["~/.ssh/id_alpha", "C:\\keys\\id_win", "/Users/client/.ssh/id_abs"])
  assert.ok(alpha.identityFiles.every((entry) => entry.clientOnly === true && !entry.exists && !entry.regularFile && !entry.readable && !entry.modeOk))
  const proxy = candidateByAlias(inventory, "proxy-box")
  assert.equal(proxy.supported, true)
  assert.deepEqual(proxy.proxy, { type: "command", command: "touch /tmp/should-not-run" })
  assert.equal(proxy.unsupported.includes("ProxyCommand"), false)
  assert.equal(proxy.unsupported.includes("ProxyJump"), false)
  assert.ok(proxy.unsupported.includes("LocalCommand"))
  assert.equal(proxy.issues.includes("unsupported-transport"), false)
  assert.ok(proxy.issues.includes("unsupported-directive"))
  assert.equal(existsSync("/tmp/should-not-run"), false)
  assert.ok(inventory.warnings.some((entry) => entry.code === "match-ignored"))
  assert.ok(inventory.warnings.some((entry) => entry.code === "wildcard-host" && entry.detail === "web-*"))
  assert.ok(inventory.warnings.some((entry) => entry.code === "wildcard-host" && entry.detail === "!skip"))
  assert.ok(inventory.warnings.some((entry) => entry.code === "unsupported-directive" && entry.detail === "LocalCommand"))
  assert.equal(
    inventory.warnings.some(
      (entry) => entry.code === "unsupported-directive" && (entry.detail === "ProxyCommand" || entry.detail === "ProxyJump"),
    ),
    false,
  )
  const serialized = JSON.stringify(inventory)
  assert.equal(serialized.includes("SECRET_CONFIG_COMMENT_MARKER"), false)
  assert.equal(serialized.includes("from_match"), false)
  const repeat = parseSshConfigText("Host alpha\n    User bob\n", "paste")
  assert.equal(candidateByAlias(repeat, "alpha").id, alpha.id)
  assert.equal(repeat.source.kind, "paste")
})

test("parseSshConfigText skips Includes without reading files and never leaks server identity paths or key material", () => {
  withHome((home) => {
    const includedPath = writeAt(home, ".ssh/included.conf", "Host included-box\n    HostName 10.20.30.41\n    User includeuser\n")
    const keyPath = writeAt(home, ".ssh/id_real", fakeOpenSshKey("SECRET_KEY_BODY_MARKER"), 0o600)
    const configPath = writeConfig(home, [
      "Include ~/.ssh/included.conf",
      "Host shared-box",
      "    HostName 10.20.30.40",
      "    User devuser",
      "    Port 2202",
      "    IdentityFile ~/.ssh/id_real",
      "    IdentitiesOnly yes",
    ])
    const includedBefore = snapshot(includedPath)
    const keyBefore = snapshot(keyPath)
    const configBefore = snapshot(configPath)
    const server = readSshConfig(home)
    const serverCandidate = candidateByAlias(server, "shared-box")
    const uploadText = [
      "# SECRET_UPLOAD_COMMENT_MARKER",
      "# -----BEGIN OPENSSH PRIVATE KEY-----",
      "Include ~/.ssh/included.conf",
      "Include /etc/passwd",
      "Host shared-box",
      "    HostName 10.20.30.40",
      "    User devuser",
      "    Port 2202",
      "    IdentityFile ~/.ssh/id_real",
      "    IdentitiesOnly yes",
    ].join("\n")
    const uploaded = parseSshConfigText(uploadText, "paste")
    assert.equal(uploaded.source.kind, "paste")
    assert.deepEqual(uploaded.candidates.map((entry) => entry.alias), ["shared-box"])
    assert.equal(uploaded.candidates.some((entry) => entry.alias === "included-box"), false)
    assert.ok(uploaded.warnings.some((entry) => entry.code === "include-unavailable" && entry.detail === "~/.ssh/included.conf"))
    assert.ok(uploaded.warnings.some((entry) => entry.code === "include-unavailable" && entry.detail === "/etc/passwd"))
    assert.equal(uploaded.warnings.some((entry) => entry.code === "include-missing" || entry.code === "include-denied"), false)
    const uploadedCandidate = candidateByAlias(uploaded, "shared-box")
    for (const field of ["alias", "name", "host", "port", "user", "auth", "identitiesOnly", "supported", "unsupported"] as const) {
      assert.deepEqual(uploadedCandidate[field], serverCandidate[field])
    }
    const identity = uploadedCandidate.identityFiles[0]
    assert.equal(identity?.clientOnly, true)
    assert.equal(identity?.path, "")
    assert.equal(identity?.displayPath, "~/.ssh/id_real")
    assert.equal(identity?.basename, "id_real")
    assert.equal(identity?.exists, false)
    assert.equal(identity?.regularFile, false)
    assert.equal(identity?.readable, false)
    assert.equal(identity?.modeOk, false)
    assert.ok(uploadedCandidate.issues.includes("identity-file-client"))
    assert.equal(uploadedCandidate.issues.includes("identity-file-missing"), false)
    const serialized = JSON.stringify(uploaded)
    for (const secret of [home, "SECRET_KEY_BODY_MARKER", "SECRET_UPLOAD_COMMENT_MARKER", "PRIVATE KEY", "BEGIN OPENSSH"]) {
      assert.equal(serialized.includes(secret), false)
    }
    assert.deepEqual(snapshot(includedPath), includedBefore)
    assert.deepEqual(snapshot(keyPath), keyBefore)
    assert.deepEqual(snapshot(configPath), configBefore)
  })
})

test("parseSshConfigText validates type, NUL, whitespace and exact 128KiB size boundaries", () => {
  assertImportError(() => parseSshConfigText(42 as unknown as string), 400, "SSH_CONFIG_TEXT_INVALID")
  const nulError = assertImportError(() => parseSshConfigText("Host bad-box\u0000\n    User root\n"), 400, "SSH_CONFIG_TEXT_INVALID")
  assert.equal(nulError.message.includes("bad-box"), false)
  assertImportError(() => parseSshConfigText(" \n\t\r\n "), 400, "SSH_CONFIG_TEXT_EMPTY")
  const base = "Host boundary-box\n    User root\n"
  const boundary = base + "#".repeat(MAX_SSH_CONFIG_TEXT_BYTES - Buffer.byteLength(base, "utf8"))
  assert.equal(Buffer.byteLength(boundary, "utf8"), MAX_SSH_CONFIG_TEXT_BYTES)
  const parsed = parseSshConfigText(boundary)
  assert.equal(candidateByAlias(parsed, "boundary-box").user, "root")
  const tooLarge = boundary + "#"
  assert.equal(Buffer.byteLength(tooLarge, "utf8"), MAX_SSH_CONFIG_TEXT_BYTES + 1)
  const largeError = assertImportError(() => parseSshConfigText(tooLarge), 413, "SSH_CONFIG_TEXT_TOO_LARGE")
  assert.equal(largeError.message.includes("boundary-box"), false)
  const unicode = "Host uni-box\n    User root\n#" + "中".repeat(MAX_SSH_CONFIG_TEXT_BYTES)
  assertImportError(() => parseSshConfigText(unicode), 413, "SSH_CONFIG_TEXT_TOO_LARGE")
})
