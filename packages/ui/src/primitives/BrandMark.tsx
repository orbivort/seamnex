import { cn } from '@seamnex/utils';

/**
 * The product mark: a plate carrying the "S" letterform, a thread leaving its top terminal and a
 * node at the end of it — the join and the connection in one drawing.
 *
 * The geometry is shared verbatim with the marketing site (`seamnex-website`,
 * `src/components/Wordmark.astro`) and with the inline tab icon in both `index.html` files.
 * `scripts/check-brand-icon.mjs` compares the path data here against the decoded favicons, so the
 * three surfaces cannot drift the way the old monogram literals did.
 *
 * Colours come from the brand tier only, and they are fixed rather than `light-dark()`: the plate
 * is `mark-ink-fill` and the glyph `ink-text`, so the mark reads the same on the paper splash and
 * on the chrome strip that never inverts. `size` is the caller's: 32px in the lockup, 40px on the
 * splash, both square so the 32-unit viewBox scales without touching the drawing.
 */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      aria-hidden
      focusable="false"
      className={cn('size-8 shrink-0 text-ink-text', className)}
    >
      <rect width="32" height="32" rx="7.5" className="fill-mark-ink-fill" />
      <g fill="none" stroke="currentColor">
        <path
          transform="translate(16 16) scale(1.03) translate(-16 -16)"
          d="M21.3 10.6 C21.3 7.7 11.0 7.2 10.9 12.3 C10.8 15.4 14.4 14.6 16.1 16.0 C18.0 17.5 21.2 17.1 21.2 19.9 C21.2 24.3 11.2 24.0 10.8 21.2"
          strokeWidth={4.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M23.1 8.8 L25.2 6.7" strokeWidth={1.9} strokeLinecap="round" />
      </g>
      <rect x="24.6" y="4.3" width="3.2" height="3.2" rx="0.7" fill="currentColor" />
    </svg>
  );
}
