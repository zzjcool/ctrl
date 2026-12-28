import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { VIEW_IMAGE_TOOL } from "../shared/media-markers.ts"
import type { ImageAttachments } from "./attachments.ts"
import { viewableImage } from "./images.ts"
import { fallbackOriginalName, mediaDisplayNameForFile, mediaMetaForFile } from "./names.ts"
import path from "node:path"
import { formatBatchSummary, parseStringBatch } from "../shared/tool-batch.ts"
import { countLimit, limitExceededMessage } from "../shared/limits.ts"

export { VIEW_IMAGE_TOOL }

interface ViewImageOptions {
  agentHome: string
  sessionId: string
  attachments: ImageAttachments
}

function schema(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false }
}

export const VIEW_IMAGE_BATCH_MAX = 8

export const VIEW_IMAGE_BATCH_LIMIT = countLimit(VIEW_IMAGE_BATCH_MAX)

export const VIEW_IMAGE_BATCH_MAX_HARD = VIEW_IMAGE_BATCH_LIMIT.hard


function attachmentSuffix(file: string): string {
  const meta = mediaMetaForFile(file)
  if (meta === undefined) return ""
  const ext = path.extname(meta.storedName).slice(1)
  const kind = meta.kind === "image" || meta.kind === "video" || meta.kind === "text" ? meta.kind : "binary"
  if (meta.originalName === fallbackOriginalName(ext, kind)) return ""
  return ` (${mediaDisplayNameForFile(file)})`
}

export function createViewImageTool(opts: ViewImageOptions): ToolSpec {
  return {
    name: VIEW_IMAGE_TOOL,
    description:
      "Look at an image yourself — a screenshot the user sent, or a picture a worker produced. " +
      "Give an absolute path to a PNG, JPEG or WebP file of at most 5 MB, under your agent home or /tmp. " +
      "The picture comes back on the next step as a view_image note of your own, marked as read by you and not sent by the user. " +
      `Pass paths to queue up to ${VIEW_IMAGE_BATCH_MAX} images in one call (more rejected with a fix hint). ` +
      "Images inside a user message are already attached; do not re-attach those.",
    parameters: schema(
      {
        path: {
          type: "string",
          description: "Absolute path to the image file under your agent home or /tmp (PNG, JPEG or WebP, at most 5 MB; other paths/files rejected).",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          maxItems: VIEW_IMAGE_BATCH_MAX,
          description: `Several absolute image paths in one call (1–${VIEW_IMAGE_BATCH_MAX} items; more rejected with a fix hint).`,
        },
      },
      [],
    ),
    async execute(args): Promise<ToolResult> {
      const parsed = parseStringBatch(args, {
        singleKey: "path",
        batchKey: "paths",
        maxItems: Number.MAX_SAFE_INTEGER,
        rejectOverflow: true,
        emptyError: "view_image requires path or paths",
      })
      if (!parsed.ok) return { ok: false, output: parsed.error }
      if (parsed.values.length > VIEW_IMAGE_BATCH_MAX_HARD) {
        return {
          ok: false,
          output: limitExceededMessage({
            prefix: "view_image: ",
            label: "paths 收到",
            current: parsed.values.length,
            spec: VIEW_IMAGE_BATCH_LIMIT,
            kind: "count",
            fix: `请减少到 ≤${VIEW_IMAGE_BATCH_MAX} 项（容错上限 ${VIEW_IMAGE_BATCH_MAX_HARD} 项；拆成多次调用，或只挑最关键的几张图）`,
          }),
        }
      }
      if (!parsed.usedBatch && parsed.values.length === 1) {
        const checked = viewableImage(parsed.values[0] as string, opts.agentHome)
        if ("error" in checked) return { ok: false, output: checked.error }
        opts.attachments.queue(opts.sessionId, checked.path)
        return { ok: true, output: `attached ${checked.path} — you will see it on the next step${attachmentSuffix(checked.path)}` }
      }
      const lines: string[] = []
      let succeeded = 0
      for (const raw of parsed.values) {
        const checked = viewableImage(raw, opts.agentHome)
        if ("error" in checked) {
          lines.push(`${raw}: ${checked.error}`)
          continue
        }
        opts.attachments.queue(opts.sessionId, checked.path)
        succeeded += 1
        lines.push(`attached ${checked.path} — you will see it on the next step${attachmentSuffix(checked.path)}`)
      }
      return {
        ok: succeeded > 0,
        output: formatBatchSummary("view_image", parsed.values.length, succeeded, lines),
      }
    },
  }
}
