import { describe, expect, it } from 'vitest'
import { luminance, monoPixelOn } from './mono'

describe('monochrome pixel rule', () => {
  it('lights every OLED pixel that is not almost black', () => {
    expect(monoPixelOn('#000000', 'OLED')).toBe(false)
    expect(monoPixelOn('#101010', 'OLED')).toBe(false)
    expect(monoPixelOn('#21251f', 'OLED')).toBe(true)
    expect(monoPixelOn('#ffffff', 'LED Matrix')).toBe(true)
  })

  it('inks only dark e-paper pixels', () => {
    expect(monoPixelOn('#1b1b1b', 'E-Paper')).toBe(true)
    expect(monoPixelOn('#e7e7e7', 'E-Paper')).toBe(false)
  })

  it('reads short hex colors and treats unknown values as white', () => {
    expect(luminance('#fff')).toBeCloseTo(255)
    expect(luminance('none')).toBe(255)
  })
})
