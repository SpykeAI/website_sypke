/**
 * Spyke AI Phone Lines Configuration
 * Provides available outbound calling and SMS numbers.
 */

export interface PhoneLine {
  id: string;
  number: string;
  label: string;
  formatted: string;
  flag: string;
  badge: string;
  type: "Voice & SMS" | "Toll-Free" | "Direct Line" | "Support";
  isDefault?: boolean;
}

export const DEFAULT_PHONE_LINES: PhoneLine[] = [
  {
    id: "primary-us",
    number: "+13464770028",
    label: "Primary US Line",
    formatted: "+1 (346) 477-0028",
    flag: "🇺🇸",
    badge: "Live WebRTC & SMS",
    type: "Voice & SMS",
    isDefault: true,
  },
  {
    id: "plumber-us",
    number: "+16027312008",
    label: "VAPI Plumber Line",
    formatted: "+1 (602) 731-2008",
    flag: "🇺🇸",
    badge: "Plumber Outbound & Inbound",
    type: "Voice & SMS",
  },
];

export function getAvailableLines(primaryNumber?: string): PhoneLine[] {
  const primary = (primaryNumber || "+13464770028").replace(/^["']|["']$/g, "").trim();
  const lines = DEFAULT_PHONE_LINES.map((l) => ({ ...l }));

  const existingIdx = lines.findIndex((l) => l.number === primary);
  if (existingIdx !== -1) {
    lines[existingIdx].isDefault = true;
  } else if (primary) {
    lines.unshift({
      id: "active-telnyx",
      number: primary,
      label: "Active Telnyx Line",
      formatted: primary,
      flag: primary.startsWith("+91") ? "🇮🇳" : "🇺🇸",
      badge: "Connected Line",
      type: "Voice & SMS",
      isDefault: true,
    });
  }

  return lines;
}

