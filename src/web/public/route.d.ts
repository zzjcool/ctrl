export interface AddressRoute {
  page: string | null
  id: string | null
  ok: boolean
}

export function routePages(): string[]
export function pageKnown(page: string | null | undefined): boolean
export function parseHash(hash: string | null | undefined): AddressRoute
export function formatHash(page: string | null | undefined, id?: string | null): string
export function sameRoute(left: Partial<AddressRoute> | null | undefined, right: Partial<AddressRoute> | null | undefined): boolean
