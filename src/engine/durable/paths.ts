import { join } from "node:path"

export const ENGINE_DIR = "durable"

export const ENGINE_DB_FILENAME = "engine.sqlite"

export const ENGINE_JSON_FILENAME = "engine.json"

export const ENGINE_PROJECTION_FILENAME = "projection.json"

export const ENGINE_STAMP_FILENAME = "cache.json"

export interface EnginePaths {
  home: string
  dir: string
  database: string
  engineFile: string
  projectionFile: string
  stampFile: string
}

export function engineDir(home: string): string {
  return join(home, ENGINE_DIR)
}

export function engineDatabase(home: string): string {
  return join(engineDir(home), ENGINE_DB_FILENAME)
}

export function engineJsonFile(home: string): string {
  return join(engineDir(home), ENGINE_JSON_FILENAME)
}

export function engineProjectionFile(home: string): string {
  return join(engineDir(home), ENGINE_PROJECTION_FILENAME)
}

export function engineStampFile(home: string): string {
  return join(engineDir(home), ENGINE_STAMP_FILENAME)
}

export function enginePaths(home: string): EnginePaths {
  const dir = engineDir(home)
  return {
    home,
    dir,
    database: join(dir, ENGINE_DB_FILENAME),
    engineFile: join(dir, ENGINE_JSON_FILENAME),
    projectionFile: join(dir, ENGINE_PROJECTION_FILENAME),
    stampFile: join(dir, ENGINE_STAMP_FILENAME),
  }
}
