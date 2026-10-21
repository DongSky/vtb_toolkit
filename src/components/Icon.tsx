import type { CSSProperties } from "react";

const paths = {
  rooms: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  danmaku: "M21 11.5a8.4 8.4 0 0 1-9 8.5H4l-2 2V11.5a9.5 9.5 0 0 1 19 0Z M7 9h10 M7 13h6",
  recorder: "M4 5h11a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M17 9l5-3v12l-5-3 M7 10h5v4H7z",
  subtitle: "M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z M5 15h6 M14 15h5 M5 11h4 M12 11h7",
  offline: "M4 3h11l5 5v13H4z M14 3v6h6 M8 13h8 M8 17h5",
  review: "M3 4v16h18 M7 13l4-5 4 7 5-9",
  hotwords: "M4 4h7a3 3 0 0 1 3 3v14a4 4 0 0 0-4-3H3V4z M14 7a3 3 0 0 1 3-3h4v14h-3a4 4 0 0 0-4 3",
  obs: "M4 3h16a2 2 0 0 1 2 2v11H2V5a2 2 0 0 1 2-2Z M8 21h8 M12 16v5 M7 8l3 3 7-5",
  account: "M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z M4 21v-2a8 8 0 0 1 16 0v2",
  settings: "M4 7h16 M4 17h16 M8 4v6 M16 14v6",
  moon: "M20.5 14.5A9 9 0 0 1 9.5 3.5a9 9 0 1 0 11 11Z",
  sun: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.5 1.5 M17.5 17.5 19 19 M5 19l1.5-1.5 M17.5 6.5 19 5",
  arrow: "M5 12h14 M14 7l5 5-5 5",
  help: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z M9.5 8.5a2.5 2.5 0 1 1 4 2c-1 .6-1.5 1-1.5 2.5 M12 16v.1",
  wave: "M3 10v4 M7 6v12 M12 3v18 M17 7v10 M21 10v4",
  bookmark: "M6 3h12v18l-6-4-6 4z",
  play: "m9 5 11 7-11 7z",
} as const;

export type IconName = keyof typeof paths;
export default function Icon({ name, size = 20, style }: { name: IconName; size?: number; style?: CSSProperties }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" style={style}><path d={paths[name]} /></svg>;
}
