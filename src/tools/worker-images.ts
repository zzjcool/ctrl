import { readImagePart, viewableImage } from "../media/images.ts"
import type { WorkerImage } from "../ports/worker.ts"

export const MAX_STEER_IMAGES = 4

export function workerImagesOf(agentHome: string, names: readonly string[]): WorkerImage[] | string {
  if (names.length > MAX_STEER_IMAGES) return `at most ${MAX_STEER_IMAGES} images per steer`
  const images: WorkerImage[] = []
  for (const name of names) {
    const viewable = viewableImage(name, agentHome)
    if ("error" in viewable) return viewable.error
    const read = readImagePart(viewable.path)
    if (read.ok !== true) return `${viewable.path} could not be read: ${read.reason}`
    const part = read.part
    if (part.type !== "image") return `${viewable.path} is not an image`
    images.push({ data: part.dataBase64, mimeType: part.mimeType })
  }
  return images
}
