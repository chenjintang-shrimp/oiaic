/**
 * X11 keysym → IBM PC PS/2 Set 1 make/break scancode translation table (US layout).
 *
 * Used by Hyper-V's `Msvm_Keyboard.TypeScancodes(uint8[])` so key injection
 * bypasses host Windows keyboard-layout translation (unlike `PressKey`/`ReleaseKey`
 * which take Win32 Virtual-Key codes).
 *
 * Extended keys emit the `0xE0` prefix byte before both make and break codes;
 * break code is `make | 0x80`.
 */
import {
  XK_ALT_L,
  XK_BACKSPACE,
  XK_CONTROL_L,
  XK_DELETE,
  XK_DOWN,
  XK_END,
  XK_ESCAPE,
  XK_F1,
  XK_HOME,
  XK_INSERT,
  XK_LEFT,
  XK_PAGE_DOWN,
  XK_PAGE_UP,
  XK_RETURN,
  XK_RIGHT,
  XK_SHIFT_L,
  XK_SUPER_L,
  XK_SUPER_R,
  XK_TAB,
  XK_UP,
} from "../keysyms.js";

interface Ps2Entry {
  code: number;
  extended?: boolean;
}

const KEYSYM_TO_PS2 = new Map<number, Ps2Entry>([
  // Top row digits
  [0x31, { code: 0x02 }], // 1
  [0x32, { code: 0x03 }], // 2
  [0x33, { code: 0x04 }], // 3
  [0x34, { code: 0x05 }], // 4
  [0x35, { code: 0x06 }], // 5
  [0x36, { code: 0x07 }], // 6
  [0x37, { code: 0x08 }], // 7
  [0x38, { code: 0x09 }], // 8
  [0x39, { code: 0x0a }], // 9
  [0x30, { code: 0x0b }], // 0
  [0x2d, { code: 0x0c }], // -
  [0x3d, { code: 0x0d }], // =

  // QWERTY row
  [0x71, { code: 0x10 }], // q
  [0x77, { code: 0x11 }], // w
  [0x65, { code: 0x12 }], // e
  [0x72, { code: 0x13 }], // r
  [0x74, { code: 0x14 }], // t
  [0x79, { code: 0x15 }], // y
  [0x75, { code: 0x16 }], // u
  [0x69, { code: 0x17 }], // i
  [0x6f, { code: 0x18 }], // o
  [0x70, { code: 0x19 }], // p
  [0x5b, { code: 0x1a }], // [
  [0x5d, { code: 0x1b }], // ]

  // ASDF row
  [0x61, { code: 0x1e }], // a
  [0x73, { code: 0x1f }], // s
  [0x64, { code: 0x20 }], // d
  [0x66, { code: 0x21 }], // f
  [0x67, { code: 0x22 }], // g
  [0x68, { code: 0x23 }], // h
  [0x6a, { code: 0x24 }], // j
  [0x6b, { code: 0x25 }], // k
  [0x6c, { code: 0x26 }], // l
  [0x3b, { code: 0x27 }], // ;
  [0x27, { code: 0x28 }], // '
  [0x60, { code: 0x29 }], // `
  [0x5c, { code: 0x2b }], // \

  // ZXCV row
  [0x7a, { code: 0x2c }], // z
  [0x78, { code: 0x2d }], // x
  [0x63, { code: 0x2e }], // c
  [0x76, { code: 0x2f }], // v
  [0x62, { code: 0x30 }], // b
  [0x6e, { code: 0x31 }], // n
  [0x6d, { code: 0x32 }], // m
  [0x2c, { code: 0x33 }], // ,
  [0x2e, { code: 0x34 }], // .
  [0x2f, { code: 0x35 }], // /

  // Whitespace, control, modifiers
  [XK_ESCAPE, { code: 0x01 }],
  [XK_BACKSPACE, { code: 0x0e }],
  [XK_TAB, { code: 0x0f }],
  [XK_RETURN, { code: 0x1c }],
  [XK_CONTROL_L, { code: 0x1d }],
  [XK_SHIFT_L, { code: 0x2a }],
  [XK_ALT_L, { code: 0x38 }],
  [0x20, { code: 0x39 }], // space

  // Function keys F1..F12
  [XK_F1 + 0, { code: 0x3b }],
  [XK_F1 + 1, { code: 0x3c }],
  [XK_F1 + 2, { code: 0x3d }],
  [XK_F1 + 3, { code: 0x3e }],
  [XK_F1 + 4, { code: 0x3f }],
  [XK_F1 + 5, { code: 0x40 }],
  [XK_F1 + 6, { code: 0x41 }],
  [XK_F1 + 7, { code: 0x42 }],
  [XK_F1 + 8, { code: 0x43 }],
  [XK_F1 + 9, { code: 0x44 }],
  [XK_F1 + 10, { code: 0x57 }],
  [XK_F1 + 11, { code: 0x58 }],

  // Extended navigation & Super keys (0xE0 prefix)
  [XK_HOME, { code: 0x47, extended: true }],
  [XK_UP, { code: 0x48, extended: true }],
  [XK_PAGE_UP, { code: 0x49, extended: true }],
  [XK_LEFT, { code: 0x4b, extended: true }],
  [XK_RIGHT, { code: 0x4d, extended: true }],
  [XK_END, { code: 0x4f, extended: true }],
  [XK_DOWN, { code: 0x50, extended: true }],
  [XK_PAGE_DOWN, { code: 0x51, extended: true }],
  [XK_INSERT, { code: 0x52, extended: true }],
  [XK_DELETE, { code: 0x53, extended: true }],
  [XK_SUPER_L, { code: 0x5b, extended: true }],
  [XK_SUPER_R, { code: 0x5c, extended: true }],
]);

/**
 * Convert an X11 keysym + press/release state into PS/2 Set 1 scancode bytes.
 * Returns null if the keysym has no mapping.
 */
export function keysymToPs2Scancodes(keysym: number, down: boolean): number[] | null {
  const entry = KEYSYM_TO_PS2.get(keysym);
  if (!entry) return null;
  const byte = down ? entry.code : entry.code | 0x80;
  return entry.extended ? [0xe0, byte] : [byte];
}
