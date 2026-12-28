export const MACHINE_METRICS_POLL_MS: number

export const MACHINE_METRICS_BACKOFF_MAX_MS: number

export const MACHINE_METRICS_UNAVAILABLE: string

export interface MachineMetrics {
  available: boolean
  sampledAt: string | null
  cpuPercent: number | null
  memUsedBytes: number | null
  memTotalBytes: number | null
  memPercent: number | null
  netRxBps: number | null
  netTxBps: number | null
  error: string | null
}

export interface MachineMetricTexts {
  cpu: string
  mem: string
  down: string
  up: string
  memDetail: string
}

export interface RollingMetricValue {
  node: HTMLElement
  update: (text: string, ariaLabel?: string) => void
  disconnect: () => void
}

export function metricBackoffMs(failures: unknown): number

export function normalizeMachineMetrics(raw: unknown): MachineMetrics

export function unavailableMachineMetrics(error?: string): MachineMetrics

export function formatMetricPercent(value: unknown): string

export function formatMetricRate(bytesPerSec: unknown): string

export function formatMetricBytes(bytes: unknown): string

export function machineMetricTexts(sample: unknown): MachineMetricTexts

export function createRollingMetricValue(kind: string): RollingMetricValue | null
