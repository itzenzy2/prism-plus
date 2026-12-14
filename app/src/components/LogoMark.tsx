import { useId } from "react";

const PRISM = "M29.4 10.2a3 3 0 0 1 5.2 0l19.2 35.8a3 3 0 0 1-2.6 4.4H12.8a3 3 0 0 1-2.6-4.4z";

/** Minimal monochrome geometric mark for Prism Plus. */
export function LogoMark({ size = 22, glass = "white" }: { size?: number; glass?: "white" | "indigo" }) {
  const id = useId().replace(/:/g, "");
  const white = glass === "white";
  const fg = white ? "#ffffff" : "currentColor";
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true" className="logo-mark">
      <defs>
        <linearGradient id={`${id}f`} x1="16" y1="10" x2="48" y2="52" gradientUnits="userSpaceOnUse">
          <stop stopColor={fg} stopOpacity={white ? 0.24 : 0.18} />
          <stop offset="1" stopColor={fg} stopOpacity={white ? 0.05 : 0.04} />
        </linearGradient>
      </defs>
      <path d={PRISM} fill={`url(#${id}f)`} stroke={fg} strokeOpacity={white ? 0.92 : 0.85} strokeWidth="2.4" strokeLinejoin="round" />
      <path d="M32 11.5L32 50" stroke={fg} strokeOpacity={white ? 0.28 : 0.24} strokeWidth="1.6" />
      <path d="M18.5 38.5L45.5 29.5" stroke={fg} strokeOpacity={white ? 0.72 : 0.65} strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

/** Mark on the matte carbon rounded brand tile (reads cleanly in both themes). */
export function BrandTile({ size = 28 }: { size?: number }) {
  return (
    <span className="brand-tile" style={{ width: size, height: size, borderRadius: size * 0.29 }}>
      <LogoMark size={Math.round(size * 0.76)} />
    </span>
  );
}
