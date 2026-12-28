/**
 * Thin accessible table primitives (WCAG 2.2 SC 1.3.1: H39 caption + H63 header cell scope).
 *
 * `DataTable` requires a descriptive `caption` (visually hidden with `sr-only` by default, or
 * visible when `captionVisible` is true) and wraps the table in a horizontal scroll container
 * so wide two-dimensional tables remain readable at 400% zoom (WCAG 2.2 SC 1.4.10).
 * `Th` defaults `scope="col"` and accepts `"row"`, `"colgroup"`, or `"rowgroup"`.
 */
import type { ReactNode, TableHTMLAttributes, ThHTMLAttributes } from 'react'

export interface DataTableProps extends Omit<TableHTMLAttributes<HTMLTableElement>, 'children'> {
  /** Required accessible caption describing the table's contents. */
  caption: string
  /** Render the caption visibly above the table instead of hiding it with `sr-only`. */
  captionVisible?: boolean
  /** Wrapper element class (defaults to `overflow-x-auto`; pass `null` to omit the wrapper). */
  wrapperClassName?: string | null
  /** Apply scroll-padding-top to the scroll wrapper so a sticky thead does not obscure focused rows. */
  stickyHeader?: boolean
  children: ReactNode
}

export function DataTable({
  caption,
  captionVisible = false,
  wrapperClassName = 'overflow-x-auto',
  stickyHeader = false,
  children,
  ...tableProps
}: DataTableProps) {
  const table = (
    <table {...tableProps}>
      <caption
        className={
          captionVisible
            ? 'mb-1 text-left text-[12px] font-semibold text-[color:var(--color-ink-2)]'
            : 'sr-only'
        }
      >
        {caption}
      </caption>
      {children}
    </table>
  )
  if (wrapperClassName === null) return table
  const resolvedWrapperClassName =
    stickyHeader && !wrapperClassName.includes('scroll-pad-sticky-thead')
      ? `${wrapperClassName} scroll-pad-sticky-thead`.trim()
      : wrapperClassName
  return <div className={resolvedWrapperClassName}>{table}</div>
}

export interface ThProps extends ThHTMLAttributes<HTMLTableCellElement> {
  scope?: 'col' | 'row' | 'colgroup' | 'rowgroup'
}

export function Th({ scope = 'col', ...props }: ThProps) {
  return <th scope={scope} {...props} />
}
