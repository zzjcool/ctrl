import type { IncomingMessage, ServerResponse } from "node:http"
import { HttpError, readJson, sendJson } from "./http.ts"
import { applyUpdate, checkForUpdate, UPDATE_API_PATH, UpdateError } from "../release/update.ts"

export { UPDATE_API_PATH }

export async function handleUpdateRoute(
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    if (method === "GET") {
      sendJson(response, 200, await checkForUpdate(env))
      return
    }
    if (method === "POST") {
      const body = await readJson(request)
      if (body.confirm !== true) throw new HttpError(400, "confirm: true is required to install an update")
      sendJson(response, 200, await applyUpdate(env))
      return
    }
    sendJson(response, 405, { error: `method ${method} not allowed` })
  } catch (error) {
    if (error instanceof UpdateError) throw new HttpError(error.status, error.message)
    throw error
  }
}
