import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs"
import path from "node:path"

export function managedCapabilityDir(ctrlRoot: string, kind: "skill" | "extension", id: string): string {
  return path.join(ctrlRoot, "capabilities", kind === "skill" ? "skills" : "extensions", id)
}

export function removeManagedCapabilityDir(ctrlRoot: string, kind: "skill" | "extension", id: string): void {
  rmSync(managedCapabilityDir(ctrlRoot, kind, id), { recursive: true, force: true })
}

function firstEntry(dir: string): string | undefined {
  for (const name of ["index.ts", "index.js", "index.mjs", "index.cjs", "package.json"]) {
    const candidate = path.join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return undefined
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
