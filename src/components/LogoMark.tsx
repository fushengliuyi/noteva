interface LogoMarkProps {
  size?: number;
}

/** Noteva brand mark: warm paper square, ink stems, coral diagonal. */
export function LogoMark({ size = 36 }: LogoMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 1024 1024"
      role="img"
      aria-label="Noteva"
      className="logo-mark"
    >
      <rect width="1024" height="1024" rx="224" fill="#F6F1E7" />
      <path d="M336 300 L688 724" stroke="#E2725B" strokeWidth="92" />
      <path
        d="M336 724 V300 M688 724 V300"
        stroke="#202A33"
        strokeWidth="92"
        strokeLinecap="round"
      />
    </svg>
  );
}