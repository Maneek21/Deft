/** The slash of the Deft logo (public/brand/deft-icon.png), drawn at the logo's angle in the current text colour. */
export function BrandSlash({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 254 387"
      width="0.66em"
      height="1em"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <path d="M153 0H254L100 387H0Z" />
    </svg>
  );
}
