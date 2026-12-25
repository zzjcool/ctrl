import type { AppContext } from "./route-shared.ts"
import { clearAttentionNotices } from "./wake.ts"

export function notifyFocusMutation(ctx: AppContext, focusId: string | undefined): void {
  if (focusId === undefined || focusId === "") return
  clearAttentionNotices(ctx, focusId)
}
