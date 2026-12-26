export interface InkTable {
  el: HTMLElement
  table: HTMLTableElement
  thead: HTMLTableSectionElement
  tbody: HTMLTableSectionElement | null
  row: HTMLTableRowElement | null
  cell: HTMLTableCellElement | null
  cells: HTMLTableCellElement[]
  labels: string[]
  headerCells: HTMLTableCellElement[]
  aligns: string[]
  pendingHeader: HTMLTableRowElement | null
  leading: boolean
  spaces: string
  phase: string
}

export function createInkTable(doc: Document, container: HTMLElement): InkTable
export function inkTableStartRow(doc: Document, table: InkTable): HTMLTableRowElement
export function inkTablePipe(doc: Document, table: InkTable, header: boolean): HTMLTableCellElement
export function inkTableFinishRow(doc: Document, table: InkTable): HTMLTableRowElement | null
export function inkTableLineIsSeparator(line: string): boolean
export function inkTableCommitHeader(table: InkTable): void
export function inkTableApplyAlignments(table: InkTable, line: string): void
