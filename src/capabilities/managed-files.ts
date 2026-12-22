import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs"
import path from "node:path"

export function managedCapabilityDir(ctrlRoot: string, kind: "skill" | "extension", id: string): string {
  return path.join(ctrlRoot, "capabilities", kind === "skill" ? "skills" : "extensions", id)
}

export function removeManagedCapabilityDir(ctrlRoot: string, kind: "skill" | "extension", id: string): void {
  rmSync(managedCapabilityDir(ctrlRoot, kind, id), { recursive: true, force: true })
}

function manifestEntry(dir: string): string | undefined {
  const manifest = path.join(dir, "package.json")
  if (!existsSync(manifest) || !statSync(manifest).isFile()) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"))
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
    const pi = (parsed as Record<string, unknown>).pi
    if (typeof pi !== "object" || pi === null || Array.isArray(pi)) return undefined
    const entries = (pi as Record<string, unknown>).extensions
    if (!Array.isArray(entries) || typeof entries[0] !== "string" || entries[0].trim() === "") return undefined
    const resolved = path.resolve(dir, entries[0])
    if (!resolved.startsWith(`${path.resolve(dir)}${path.sep}`)) return undefined
    return existsSync(resolved) && statSync(resolved).isFile() ? resolved : undefined
  } catch {
    return undefined
  }
}

function firstEntry(dir: string): string | undefined {
  for (const name of ["index.ts", "index.js", "index.mjs", "index.cjs"]) {
    const candidate = path.join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  const manifest = manifestEntry(dir)
  if (manifest !== undefined) return manifest
  const packageJson = path.join(dir, "package.json")
  return existsSync(packageJson) ? packageJson : undefined
}

export function copyExtensionToManaged(
  ctrlRoot: string,
  id: string,
  sourcePath: string,
): { path: string; managedDir: string } {
  const dir = managedCapabilityDir(ctrlRoot, "extension", id)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  if (statSync(sourcePath).isDirectory()) {
    cpSync(sourcePath, dir, { recursive: true })
    return { path: firstEntry(dir) ?? dir, managedDir: dir }
  }
  const copied = path.join(dir, path.basename(sourcePath))
  copyFileSync(sourcePath, copied)
  return { path: copied, managedDir: dir }
}

export function copySkillSourceToManaged(ctrlRoot: string, id: string, sourcePath: string): { path: string; managedDir: string } {
  const dir = managedCapabilityDir(ctrlRoot, "skill", id)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  if (statSync(sourcePath).isDirectory()) {
    cpSync(sourcePath, dir, { recursive: true })
  } else {
    copyFileSync(sourcePath, path.join(dir, "SKILL.md"))
  }
  return { path: path.join(dir, "SKILL.md"), managedDir: dir }
}
