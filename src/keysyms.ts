/**
 * X11 keysym tables for RFB KeyEvent injection.
 *
 * The contest VM runs X11, so keysyms are the wire vocabulary. We target
 * a US-layout guest: characters that need Shift are decomposed into
 * Shift+key sequences by the input layer, which also means every typed
 * character has an honest HID-event cost for the rate limiter.
 */

export const XK_BACKSPACE = 0xff08;
export const XK_TAB = 0xff09;
export const XK_RETURN = 0xff0d;
export const XK_ESCAPE = 0xff1b;
export const XK_DELETE = 0xffff;
export const XK_HOME = 0xff50;
export const XK_LEFT = 0xff51;
export const XK_UP = 0xff52;
export const XK_RIGHT = 0xff53;
export const XK_DOWN = 0xff54;
export const XK_PAGE_UP = 0xff55;
export const XK_PAGE_DOWN = 0xff56;
export const XK_END = 0xff57;
export const XK_INSERT = 0xff63;
export const XK_SHIFT_L = 0xffe1;
export const XK_CONTROL_L = 0xffe3;
export const XK_ALT_L = 0xffe9;
export const XK_SUPER_L = 0xffeb;
export const XK_SUPER_R = 0xffec;

export const XK_F1 = 0xffbe;

export const NAMED_KEYS: Record<string, number> = {
  backspace: XK_BACKSPACE,
  tab: XK_TAB,
  enter: XK_RETURN,
  return: XK_RETURN,
  escape: XK_ESCAPE,
  esc: XK_ESCAPE,
  delete: XK_DELETE,
  del: XK_DELETE,
  home: XK_HOME,
  end: XK_END,
  left: XK_LEFT,
  right: XK_RIGHT,
  up: XK_UP,
  down: XK_DOWN,
  pageup: XK_PAGE_UP,
  pagedown: XK_PAGE_DOWN,
  insert: XK_INSERT,
  shift: XK_SHIFT_L,
  ctrl: XK_CONTROL_L,
  control: XK_CONTROL_L,
  alt: XK_ALT_L,
  super: XK_SUPER_L,
  super_l: XK_SUPER_L,
  super_r: XK_SUPER_R,
  win: XK_SUPER_L,
  win_l: XK_SUPER_L,
  win_r: XK_SUPER_R,
  windows: XK_SUPER_L,
  meta: XK_SUPER_L,
  cmd: XK_SUPER_L,
  space: 0x20,
};
for (let i = 1; i <= 12; i++) NAMED_KEYS[`f${i}`] = XK_F1 + i - 1;

/** ASCII chars that are Shift+<base key> on a US layout. */
const SHIFTED: Record<string, string> = {
  "!": "1",
  "@": "2",
  "#": "3",
  $: "4",
  "%": "5",
  "^": "6",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
  _: "-",
  "+": "=",
  "{": "[",
  "}": "]",
  "|": "\\",
  ":": ";",
  '"': "'",
  "<": ",",
  ">": ".",
  "?": "/",
  "~": "`",
};

export interface KeyStroke {
  keysym: number;
  shift: boolean;
}

/**
 * Resolve a key name to its keystroke: named keys (arrows, f1–f12,
 * modifiers, enter...) case-insensitively, or one printable ASCII
 * character. Characters that need Shift report shift=true with the base
 * key's keysym — callers decide how to choreograph the modifier, but the
 * model is never punished for the natural spelling.
 */
export function resolveKeyStroke(name: string): KeyStroke {
  const named = NAMED_KEYS[name.toLowerCase()];
  if (named !== undefined) return { keysym: named, shift: false };
  if (name.length === 1) {
    const stroke = decomposeChar(name);
    if (stroke) return stroke;
    throw new Error(`character ${JSON.stringify(name)} is not typeable on a US layout`);
  }
  throw new Error(`unknown key "${name}"`);
}

/**
 * Decompose one printable ASCII character into (keysym, shift-needed).
 * Uppercase letters and shifted symbols report shift=true; their keysym
 * is the unshifted base key. Returns null for non-typeable characters.
 */
export function decomposeChar(char: string): KeyStroke | null {
  if (char.length !== 1) throw new Error("decomposeChar takes one character");
  const code = char.charCodeAt(0);

  if (char >= "a" && char <= "z") return { keysym: code, shift: false };
  if (char >= "A" && char <= "Z") return { keysym: code + 32, shift: true };
  if (char >= "0" && char <= "9") return { keysym: code, shift: false };

  const shiftedBase = SHIFTED[char];
  if (shiftedBase) {
    return { keysym: shiftedBase.charCodeAt(0), shift: true };
  }

  // Direct printable ASCII (space, punctuation that needs no shift).
  if (code >= 0x20 && code < 0x7f) return { keysym: code, shift: false };

  return null;
}
