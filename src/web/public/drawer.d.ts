export const SHEET_OPEN_CLASS: string
export const SHEET_HEAD_CLASS: string
export const SHEET_CLOSE_CLASS: string
export const SHEET_GRIP_CLASS: string

export function sheetOpen(doc: Document | null | undefined): boolean

export function setSheetOpen(doc: Document | null | undefined, id: string, open: boolean): boolean

export interface SheetChromeOptions {
  head?: string
  close?: string
}

export interface SheetChrome {
  head: Element | null
  close: Element | null
  grip: Element | null
}

export function prepareSheet(
  doc: Document | null | undefined,
  surface: Element | null | undefined,
  options?: SheetChromeOptions,
): SheetChrome | null

export interface SheetDrawerOptions {
  doc?: Document | null
  id?: string
  surface?: (() => Element | null) | Element | null
  scrim?: (() => Element | null) | Element | null | false
  trap?: (() => string | undefined) | string
  closeDelay?: number
  escape?: boolean
  initialFocus?: (() => Element | null) | Element | string | null
  returnFocusTo?: (() => Element | null) | Element | null
  onClose?: () => void
}

export interface SheetDrawer {
  open: () => SheetDrawer
  close: () => boolean
  isOpen: () => boolean
  destroy: () => boolean
}

export function createSheetDrawer(options?: SheetDrawerOptions): SheetDrawer
