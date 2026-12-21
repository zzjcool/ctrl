export interface HostCpuSample {
  percent: number
  cores: number
}

export interface HostMemorySample {
  usedBytes: number
  totalBytes: number
  percent: number
}

export interface HostNetworkSample {
  rxBytesPerSec: number
  txBytesPerSec: number
}

export interface HostProcessSample {
  rssBytes: number
  heapUsedBytes: number
  externalBytes: number
}

export interface HostSample {
  at: string
  cpu: HostCpuSample | null
  memory: HostMemorySample | null
  network: HostNetworkSample | null
  process: HostProcessSample | null
}
