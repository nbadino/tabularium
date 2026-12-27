/**
 * The mark: a table whose header row and middle column are merged cells, which read as a T.
 * One colour, the ink around it. `public/favicon.svg` draws the same path (Logo.test.tsx).
 */
export const MARK_PATH =
  'M2 2h28v8.6H2zM2 12.4h8.4v7.7H2zM21.6 12.4H30v7.7h-8.4zM2 21.9h8.4V30H2zM21.6 21.9H30V30h-8.4zM12.2 12.4h7.6V30h-7.6z'

/** Always next to the name, so it is decorative. */
export function LogoMark({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
      className="shrink-0"
    >
      <path fill="currentColor" d={MARK_PATH} />
    </svg>
  )
}
