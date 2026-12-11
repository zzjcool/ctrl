export type SchedulerCancel = () => void

export interface SchedulerTimers {
  after(ms: number, run: () => void): SchedulerCancel
  every(ms: number, run: () => void): SchedulerCancel
}

export const systemSchedulerTimers: SchedulerTimers = {
  after(ms, run) {
    const handle = setTimeout(run, ms)
    handle.unref?.()
    return () => {
      clearTimeout(handle)
    }
  },
  every(ms, run) {
    const handle = setInterval(run, ms)
    handle.unref?.()
    return () => {
      clearInterval(handle)
    }
  },
}
