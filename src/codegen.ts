import type { CanvasElement, DisplayPreset, Project } from './types'
import { monoPixelOn } from './mono'

export type CodeTarget = 'arduino' | 'esphome'

const hex = (value: string) => /^#[\da-f]{6}$/i.test(value) ? value.slice(1) : 'ffffff'
const cppString = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n')}"`
const yamlString = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n').replace(/%/g, '%%')}"`
const commentText = (value: string) => value.replace(/[\r\n]+/g, ' ').replace(/\*\//g, '* /')
const n = (value: number) => Math.round(value)
const isAscii = (value: string) => /^[\x20-\x7e]*$/.test(value)
const outlineOnly = (element: CanvasElement) => element.fill === 'none' || element.fill === 'transparent'
const shapeColor = (element: CanvasElement) => outlineOnly(element) ? element.stroke : element.fill
const fontId = (size: number) => `font_${Math.max(5, Math.round(size))}`
const esphomeColor = (value: string, display: DisplayPreset) => {
  // Monochrome panels only switch pixels on or off, so dark shapes erase what is under them.
  if (!display.color) return monoPixelOn(value, display.kind) ? 'COLOR_ON' : 'COLOR_OFF'
  const hexValue = Number.parseInt(hex(value), 16)
  return `Color(${(hexValue >> 16) & 0xff}, ${(hexValue >> 8) & 0xff}, ${hexValue & 0xff})`
}
const rgb565 = (color: string) => {
  const value = Number.parseInt(hex(color), 16)
  return `0x${(((value >> 19) & 0x1f) << 11 | ((value >> 10) & 0x3f) << 5 | ((value >> 3) & 0x1f)).toString(16).padStart(4, '0').toUpperCase()}`
}

function arduinoElement(element: CanvasElement, display: DisplayPreset) {
  const x = n(element.x)
  const y = n(element.y)
  const w = n(element.width)
  const h = n(element.height)

  if (element.kind === 'text') {
    if (display.library === 'u8g2') {
      if (!isAscii(element.text)) {
        // Non-ASCII text (e.g. Cyrillic) needs drawUTF8 and a font that contains those glyphs.
        const font = element.fontSize >= 14 ? 'u8g2_font_10x20_t_cyrillic' : element.fontSize >= 10 ? 'u8g2_font_6x13_t_cyrillic' : 'u8g2_font_5x7_t_cyrillic'
        return `  u8g2.setFont(${font});\n  u8g2.drawUTF8(${x}, ${y + element.fontSize}, ${cppString(element.text)});`
      }
      const font = element.fontSize >= 14 ? 'u8g2_font_helvB14_tr' : element.fontSize >= 10 ? 'u8g2_font_6x10_tr' : 'u8g2_font_5x7_tr'
      return `  u8g2.setFont(${font});\n  u8g2.drawStr(${x}, ${y + element.fontSize}, ${cppString(element.text)});`
    }
    return `  gfx->setTextSize(${Math.max(1, Math.round(element.fontSize / 8))});\n  gfx->setTextColor(${rgb565(element.fill)});\n  gfx->setCursor(${x}, ${y});\n  gfx->print(${cppString(element.text)});`
  }
  if (element.kind === 'image') return `  // Imported image "${commentText(element.name)}" is not converted to a bitmap by this generator.`
  const outline = outlineOnly(element)
  if (element.kind === 'rect') {
    if (display.library === 'u8g2') {
      // U8g2 requires the corner radius to fit inside the box, otherwise the drawing breaks.
      const radius = Math.max(0, Math.min(n(element.radius), Math.floor((Math.min(w, h) - 2) / 2)))
      return outline ? `  u8g2.drawRFrame(${x}, ${y}, ${w}, ${h}, ${radius});` : `  u8g2.drawRBox(${x}, ${y}, ${w}, ${h}, ${radius});`
    }
    return outline
      ? `  gfx->drawRoundRect(${x}, ${y}, ${w}, ${h}, ${n(element.radius)}, ${rgb565(element.stroke)});`
      : `  gfx->fillRoundRect(${x}, ${y}, ${w}, ${h}, ${n(element.radius)}, ${rgb565(element.fill)});`
  }
  if (element.kind === 'circle') {
    const radius = Math.max(1, Math.min(w, h) / 2)
    if (display.library === 'u8g2') {
      return `  u8g2.${outline ? 'drawCircle' : 'drawDisc'}(${n(x + radius)}, ${n(y + radius)}, ${n(radius)});`
    }
    return `  gfx->${outline ? 'drawCircle' : 'fillCircle'}(${n(x + radius)}, ${n(y + radius)}, ${n(radius)}, ${rgb565(shapeColor(element))});`
  }
  return display.library === 'u8g2'
    ? `  u8g2.drawLine(${x}, ${y}, ${x + w}, ${y + h});`
    : `  gfx->drawLine(${x}, ${y}, ${x + w}, ${y + h}, ${rgb565(element.stroke)});`
}

const elementColor = (element: CanvasElement) => element.kind === 'line' ? element.stroke : element.kind === 'text' ? element.fill : shapeColor(element)

function u8g2Body(project: Project, display: DisplayPreset) {
  // U8g2 draws with color 1 by default; switch to 0 only for elements that are dark on the device.
  let drawColor = 1
  return project.elements.map((element) => {
    const code = arduinoElement(element, display)
    if (element.kind === 'image') return code
    const color = monoPixelOn(elementColor(element), display.kind) ? 1 : 0
    if (color === drawColor) return code
    drawColor = color
    return `  u8g2.setDrawColor(${color});\n${code}`
  }).join('\n') + (drawColor === 1 ? '' : '\n  u8g2.setDrawColor(1);')
}

function u8g2Args(constructor: string) {
  if (/_4W_HW_SPI$/.test(constructor)) return 'U8G2_R0, /* cs=*/ 5, /* dc=*/ 16, /* reset=*/ 17'
  return 'U8G2_R0, /* reset=*/ U8X8_PIN_NONE'
}

function arduinoCode(project: Project, display: DisplayPreset) {
  if (display.library === 'u8g2' && display.u8g2Constructor) {
    const body = u8g2Body(project, display)
    return `// PixelForge · ${commentText(display.controller)} · ${display.width}×${display.height}\n// Install the U8g2 library from the Arduino Library Manager.\n#include <U8g2lib.h>\n\n${display.u8g2Constructor} u8g2(${u8g2Args(display.u8g2Constructor)});\n\nvoid setup() {\n  u8g2.begin();\n  u8g2.setFontMode(1);\n}\n\nvoid loop() {\n  u8g2.clearBuffer();\n${body}\n  u8g2.sendBuffer();\n  delay(100);\n}`
  }
  if (display.library === 'arduino-gfx' && display.gfxDriver) {
    const body = project.elements.map((element) => arduinoElement(element, display)).join('\n')
    const pins = display.boardPins ?? { sck: 18, mosi: 23, cs: 5, dc: 2, reset: 4 }
    const rotation = display.boardRotation ?? 0
    const offsets = display.boardOffsets ?? { x: 0, y: 0 }
    const args = display.gfxDriver === 'Arduino_ST7789'
      ? `bus, ${pins.reset} /* reset */, ${rotation} /* rotation */, true, ${display.width}, ${display.height}, ${offsets.x}, ${offsets.y}, ${offsets.x}, ${offsets.y}`
      : display.gfxDriver === 'Arduino_SSD1331' || display.gfxDriver === 'Arduino_ILI9225'
        ? `bus, ${pins.reset} /* reset */, ${rotation} /* rotation */`
        : `bus, ${pins.reset} /* reset */, ${rotation} /* rotation */, true`
    const backlight = pins.backlight === undefined ? '' : `  pinMode(${pins.backlight}, OUTPUT);\n  digitalWrite(${pins.backlight}, HIGH);\n`
    return `// PixelForge · ${commentText(display.boardFamily ?? display.controller)} · ${display.width}×${display.height}\n// Install Arduino_GFX_Library. Verify the board revision and pins before uploading.\n#include <Arduino_GFX_Library.h>\n\nArduino_DataBus *bus = new Arduino_ESP32SPI(${pins.dc} /* DC */, ${pins.cs} /* CS */, ${pins.sck} /* SCK */, ${pins.mosi} /* MOSI */, -1 /* MISO */);\nArduino_GFX *gfx = new ${display.gfxDriver}(${args});\n\nvoid setup() {\n  gfx->begin();\n${backlight}  gfx->fillScreen(0x0000);\n}\n\nvoid loop() {\n  gfx->fillScreen(0x0000);\n${body}\n  delay(100);\n}`
  }
  return `// ${display.controller} has no verified Arduino driver template in PixelForge yet.\n// Select a compatible display preset or add the controller-specific initialization.`
}

function esphomeElement(element: CanvasElement, display: DisplayPreset) {
  const x = n(element.x)
  const y = n(element.y)
  const w = n(element.width)
  const h = n(element.height)
  if (element.kind === 'text') {
    return `  it.printf(${x}, ${y}, id(${fontId(element.fontSize)}), ${esphomeColor(element.fill, display)}, TextAlign::TOP_LEFT, ${yamlString(element.text)});`
  }
  if (element.kind === 'image') return `  // Imported image "${commentText(element.name)}" is not converted to a bitmap by this generator.`
  if (element.kind === 'rect') {
    if (outlineOnly(element)) return `  it.rectangle(${x}, ${y}, ${w}, ${h}, ${esphomeColor(element.stroke, display)});`
    return `  it.filled_rectangle(${x}, ${y}, ${w}, ${h}, ${esphomeColor(element.fill, display)});`
  }
  if (element.kind === 'circle') {
    const radius = n(Math.max(1, Math.min(w, h) / 2))
    return `  it.${outlineOnly(element) ? 'circle' : 'filled_circle'}(${x + radius}, ${y + radius}, ${radius}, ${esphomeColor(shapeColor(element), display)});`
  }
  return `  it.line(${x}, ${y}, ${x + w}, ${y + h}, ${esphomeColor(element.stroke, display)});`
}

function esphomeCode(project: Project, display: DisplayPreset) {
  if (!display.esphomePlatform) return null
  const lines = project.elements.map((element) => esphomeElement(element, display)).join('\n')
  const texts = project.elements.filter((element) => element.kind === 'text')
  const sizes = [...new Set(texts.length ? texts.map((element) => Math.max(5, Math.round(element.fontSize))) : [12])].sort((a, b) => a - b)
  // Google Fonts ship only Latin glyphs by default; add Cyrillic when the layout needs it.
  const glyphsets = texts.some((element) => !isAscii(element.text)) ? `    glyphsets:\n      - GF_Latin_Core\n      - GF_Cyrillic_Core\n` : ''
  const font = `font:\n${sizes.map((size) => `  - file: "gfonts://Roboto Mono"\n    id: ${fontId(size)}\n    size: ${size}\n${glyphsets}`).join('')}\n`
  const lambda = `lambda: |-\n${(lines || '// Add elements to draw your screen.').split('\n').map((line) => `      ${line}`).join('\n')}`
  if (display.esphomePlatform === 'ssd1306_i2c' || display.esphomePlatform === 'ssd1327_i2c') {
    const address = display.esphomePlatform === 'ssd1327_i2c' ? '0x3D' : '0x3C'
    return `# PixelForge · ESPHome display snippet\n${font}i2c:\n  sda: GPIO21\n  scl: GPIO22\n\ndisplay:\n  - platform: ${display.esphomePlatform}\n    model: "${display.esphomeModel}"\n    address: ${address}\n    ${lambda}`
  }
  if (display.esphomePlatform === 'mipi_spi' || display.esphomePlatform === 'ili9xxx') {
    const pins = display.boardPins ?? { sck: 18, mosi: 23, cs: 5, dc: 16, reset: 4 }
    const platformOptions = display.boardPreset
      ? `    model: ${display.esphomeModel}\n`
      : `    model: ${display.esphomeModel}\n    dimensions:\n      width: ${display.width}\n      height: ${display.height}\n`
    const platform = display.esphomePlatform === 'mipi_spi' ? 'mipi_spi' : 'ili9xxx'
    const backlight = pins.backlight === undefined || display.backlightManaged ? '' : `output:\n  - platform: ledc\n    pin: GPIO${pins.backlight}\n    id: display_backlight\n\nlight:\n  - platform: monochromatic\n    output: display_backlight\n    name: Display Backlight\n    restore_mode: ALWAYS_ON\n\n`
    const psram = display.id === 't-embed-170x320' ? `psram:\n  mode: octal\n\n` : display.id === 'm5stack-core2-320x240' ? `psram:\n\n` : ''
    const boardOptions = display.boardPreset ? '' : `    cs_pin: GPIO${pins.cs}\n    dc_pin: GPIO${pins.dc}\n    reset_pin: GPIO${pins.reset}\n`
    const displayOptions = display.esphomePlatform === 'ili9xxx'
      ? `    invert_colors: false\n${boardOptions}`
      : boardOptions
    return `# PixelForge · ${commentText(display.boardFamily ?? 'ESPHome display')}\n${font}${psram}${backlight}spi:\n  clk_pin: GPIO${pins.sck}\n  mosi_pin: GPIO${pins.mosi}\n\ndisplay:\n  - platform: ${platform}\n${platformOptions}${displayOptions}    rotation: ${display.esphomeRotation ?? 0}\n    ${lambda}`
  }
  if (display.esphomePlatform === 'st7789v' && display.esphomeModel) {
    const pins = display.boardPins ?? { sck: 18, mosi: 23, cs: 5, dc: 16, reset: 4 }
    return `# PixelForge · ${commentText(display.boardFamily ?? 'ESPHome display')}\n${font}spi:\n  clk_pin: GPIO${pins.sck}\n  mosi_pin: GPIO${pins.mosi}\n\ndisplay:\n  - platform: st7789v\n    model: ${display.esphomeModel}\n    cs_pin: GPIO${pins.cs}\n    dc_pin: GPIO${pins.dc}\n    reset_pin: GPIO${pins.reset}\n    ${lambda}`
  }
  if (display.esphomePlatform === 'waveshare_epaper' && display.esphomeModel) {
    return `# PixelForge · ESPHome display snippet\n${font}spi:\n  clk_pin: GPIO18\n  mosi_pin: GPIO23\n\ndisplay:\n  - platform: waveshare_epaper\n    model: ${display.esphomeModel}\n    cs_pin: GPIO5\n    dc_pin: GPIO16\n    busy_pin: GPIO4\n    reset_pin: GPIO17\n    ${lambda}`
  }
  if (display.esphomePlatform === 'max7219digit') {
    return `# PixelForge · ESPHome display snippet\n${font}spi:\n  clk_pin: GPIO18\n  mosi_pin: GPIO23\n\ndisplay:\n  - platform: max7219digit\n    cs_pin: GPIO5\n    num_chips: ${Math.max(1, Math.ceil(display.width / 8))}\n    intensity: 3\n    ${lambda}`
  }
  return null
}

export function generateCode(target: CodeTarget, project: Project, display: DisplayPreset) {
  if (target === 'arduino') {
    if (display.library === 'esphome' || display.library === 'u8g2' && !display.u8g2Constructor || display.library === 'arduino-gfx' && !display.gfxDriver) return null
    return arduinoCode(project, display)
  }
  return esphomeCode(project, display)
}
