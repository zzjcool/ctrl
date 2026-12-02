export interface PartialHoldDeps {
  text: () => string
  showAll: () => void
  key: () => string
}

export interface PartialHold {
  text(): string
  key(): string
  hold(): void
  release(turnKey?: string): boolean
}

export function createPartialHold(deps: PartialHoldDeps): PartialHold
