export interface TaskHandle {
  name: string
  unregister: () => void
}

const counts = new Map<string, number>()

export function registerTask(name: string): TaskHandle {
  const trimmed = name.trim()
  if (trimmed === "") throw new Error("registerTask requires a non-empty task name")
  counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1)
  let released = false
  return {
    name: trimmed,
    unregister: () => {
      if (released) return
      released = true
      const left = (counts.get(trimmed) ?? 1) - 1
      if (left > 0) counts.set(trimmed, left)
      else counts.delete(trimmed)
    },
  }
}

export function activeTaskNames(): string[] {
  return [...counts.keys()].sort()
}

export function describeActiveTasks(): string {
  const names = activeTaskNames()
  return names.length === 0 ? "none" : names.join(",")
}

export function __resetTaskRegistryForTests(): void {
  counts.clear()
}
