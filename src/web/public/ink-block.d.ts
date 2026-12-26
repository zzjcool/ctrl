export interface LeadInfo {
  kind: string
  markerLen: number
  level?: number
  ordered?: boolean
  start?: number
  fenceChar?: string
  fenceLen?: number
}

export function classifyLead(raw: string, atEnd?: boolean): LeadInfo
