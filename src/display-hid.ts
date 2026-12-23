/**
 * Transport-agnostic display + HID client interface shared by `InputShaper`,
 * `HidQueue`, contest tools, and seat workers.
 *
 * `RfbClient` satisfies this interface out of the box (for VMware, QEMU, or
 * any VNC-capable hypervisor), while `HypervWmiClient` implements the same
 * contract natively over Hyper-V WMI v2 (`root\virtualization\v2`) with zero
 * guest agent and zero network stack.
 */
export interface DisplayHidClient {
  readonly width: number;
  readonly height: number;
  readonly cursorX: number;
  readonly cursorY: number;

  /** Capture the current framebuffer as PNG bytes. */
  screenshot(): Buffer | Promise<Buffer>;

  /** Inject one keyboard event (X11 keysym, down/up). */
  sendKeyEvent(keysym: number, down: boolean): void | Promise<void>;

  /** Inject one absolute pointer event (pixel coords, RFB button bitmask 1/2/4). */
  sendPointerEvent(x: number, y: number, buttonMask: number): void | Promise<void>;

  /**
   * Optional native mouse-wheel scroll (used by Hyper-V `Msvm_SyntheticMouse.SetScrollPosition`).
   * When omitted, `InputShaper` falls back to RFB pointer wheel bits 3/4 (masks 8/16).
   */
  sendScrollEvent?(direction: "up" | "down"): void | Promise<void>;

  /** Cleanly release the underlying transport/sidecar. */
  stop(): void;
}
