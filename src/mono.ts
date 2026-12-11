import type { DisplayKind } from './types'

// One rule for monochrome screens, shared by the editor preview, the PNG render and the
// generated code, so all three agree on which colors light a pixel.
//
// OLED and LED panels light every pixel that is not (almost) black, like ESPHome's
// Color::is_on(). E-paper inks every pixel that is darker than mid-grey.
export const OLED_ON_THRESHOLD = 24
export const PAPER_INK_THRESHOLD = 128

export function luminance(color: string) {
  const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color.trim())?.[1]
  if (!hex) return 255
  const full = hex.length === 3 ? [...hex].map((part) => part + part).join('') : hex
  const value = Number.parseInt(full, 16)
  return ((value >> 16) & 0xff) * .299 + ((value >> 8) & 0xff) * .587 + (value & 0xff) * .114
}

/** True when a pixel of this color is lit (OLED / LED) or inked (e-paper). */
export function monoPixelOn(color: string, kind: DisplayKind) {
  const value = luminance(color)
  return kind === 'E-Paper' ? value < PAPER_INK_THRESHOLD : value > OLED_ON_THRESHOLD
}
