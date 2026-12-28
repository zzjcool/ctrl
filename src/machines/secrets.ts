import { chmodSync, mkdirSync } from "node:fs"
import path from "node:path"
import { readSecrets, resolveSecretRef, secretStorageKey, writeSecrets } from "../capabilities/secrets.ts"
import { maskSecretTail } from "../shared/machine-types.ts"

export function machinesSecretsFile(ctrlRoot: string): string {
  return path.join(ctrlRoot, "secrets", "machines.json")
}

export function machinesDir(ctrlRoot: string): string {
  return path.join(ctrlRoot, "machines")
}

export function knownHostsFile(ctrlRoot: string): string {
  return path.join(machinesDir(ctrlRoot), "known_hosts")
}

export function knownHostsAlias(machineId: string): string {
  return `ctrl-${machineId.replace(/[^a-zA-Z0-9._-]/gu, "_")}`
}

export function machineCredentialRef(machineId: string): string {
  return `secret://machines/${encodeURIComponent(machineId)}/key`
}

export function machineProxyPasswordRef(machineId: string): string {
  return `secret://machines/${encodeURIComponent(machineId)}/proxy`
}

export function ensureMachinesDirs(ctrlRoot: string): void {
  const secretsDir = path.join(ctrlRoot, "secrets")
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 })
  try { chmodSync(secretsDir, 0o700) } catch {}
  mkdirSync(machinesDir(ctrlRoot), { recursive: true, mode: 0o700 })
  try { chmodSync(machinesDir(ctrlRoot), 0o700) } catch {}
}

export function readMachineCredential(ctrlRoot: string, ref: string | undefined): string | undefined {
  if (ref === undefined || ref === "") return undefined
  return resolveSecretRef(ref, machinesSecretsFile(ctrlRoot))
}

export function writeMachineCredential(ctrlRoot: string, ref: string, value: string): void {
  const file = machinesSecretsFile(ctrlRoot)
  const secrets = readSecrets(file)
  const key = secretStorageKey(ref)
  if (key === undefined) throw new Error(`invalid machine credential ref: ${ref}`)
  secrets[key] = value
  writeSecrets(file, secrets)
}

export function deleteMachineCredential(ctrlRoot: string, ref: string | undefined): void {
  if (ref === undefined || ref === "") return
  const file = machinesSecretsFile(ctrlRoot)
  const secrets = readSecrets(file)
  const key = secretStorageKey(ref)
  if (key === undefined || !(key in secrets)) return
  delete secrets[key]
  writeSecrets(file, secrets)
}

export function machineCredentialMask(ctrlRoot: string, ref: string | undefined): {
  credentialRef?: string
  hasCredential: boolean
  credentialHint: string
} {
  const value = readMachineCredential(ctrlRoot, ref)
  return {
    ...(ref === undefined || ref === "" ? {} : { credentialRef: ref }),
    hasCredential: value !== undefined,
    credentialHint: maskSecretTail(value),
  }
}

export function hasMachineProxyPassword(ctrlRoot: string, machineId: string): boolean {
  const value = readMachineCredential(ctrlRoot, machineProxyPasswordRef(machineId))
  return value !== undefined && value !== ""
}
