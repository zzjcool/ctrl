export interface AddressRoute {
  page: string | null
  id: string | null
  sub?: string | null
  ok: boolean
}

export function routePages(): string[]
export function pageKnown(page: string | null | undefined): boolean
export function legacyHash(hash: string | null | undefined): string
export function parseHash(hash: string | null | undefined): AddressRoute
export function formatHash(page: string | null | undefined, id?: string | null, sub?: string | null): string
export function sameRoute(left: Partial<AddressRoute> | null | undefined, right: Partial<AddressRoute> | null | undefined): boolean
