export const BREAKPOINTS: { phone: number; sheet: number; mid: number }

export interface LayoutView {
  panel: boolean
  page: string | null
  detail: string | null
}

export interface LayoutSurfaces {
  phone: boolean
  autoOpenSheet: boolean
  rail: "column" | "sheet"
  work: "column" | "in-sheet"
  sheet: boolean
}

export interface PageSpec {
  title?: string
}

export interface RegisteredPage {
  name: string
  title: string
}

export interface DetailSpec {
  list?: string | null
  host?: string | null
}

export interface RegisteredDetail {
  page: string
  name: string
  list: string | null
  host: string | null
}

export const ESCAPE_ORDER: string[]

export function registerPage(name: string, spec?: PageSpec): RegisteredPage | null
export function registerDetail(page: string, name: string, spec?: DetailSpec): RegisteredDetail | null
export function pages(): string[]
export function pageSpec(name: string): RegisteredPage | null
export function detailSpec(name: string): RegisteredDetail | null
export function detailsOf(page: string): string[]

export function railCompact(width: number): boolean
export function surfacesFor(width: number): LayoutSurfaces
export function mountPhone(surfaces: Partial<LayoutSurfaces> | null | undefined): boolean
export function ensureSheetOpen(surfaces: Partial<LayoutSurfaces> | null | undefined, view?: LayoutView | null): boolean
export function phonePlacement(
  surfaces: Partial<LayoutSurfaces> | null | undefined,
  view?: LayoutView | null,
): { mount: boolean; openSheet: boolean }

export function createView(seed?: Partial<LayoutView>): LayoutView
export function pageOpen(view: LayoutView | null | undefined): boolean
export function detailOpen(view: LayoutView | null | undefined): boolean
export function sheetOpen(view: LayoutView | null | undefined): boolean
export function layersOf(view: LayoutView | null | undefined): Record<string, boolean>
export function nextEscapeTarget(layers: Record<string, boolean> | null | undefined): string | null
export function levelOf(view: LayoutView | null | undefined): string | null
export function enterPage(view: LayoutView, name: string): LayoutView
export function enterDetail(view: LayoutView, name: string): LayoutView
export function back(view: LayoutView): LayoutView
export function close(view: LayoutView): LayoutView

export function canPreempt(kind: string | null | undefined): boolean
