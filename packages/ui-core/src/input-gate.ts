/**
 * Every input of a 10-foot UI passes here first (capture phase on `window`). While the gate is closed the menu is
 * hidden: the first input only brings it back and reaches nobody else.
 */

/** A key counts as held until its `keyup` or until it has been quiet for this long (CEC sends no reliable `keyup`). */
export const INPUT_GATE_QUIET_MS = 300;
/** Mouse travel within {@link POINTER_WINDOW_MS} that counts as intended; a trembling sensor stays below. */
export const POINTER_THRESHOLD_PX = 24;
export const POINTER_WINDOW_MS = 500;

export interface InputGateOptions {
  /** An input arrived while the gate was closed; it is open again now. */
  onReveal: () => void;
  /** Any deliberate input, swallowed or not. */
  onActivity?: () => void;
  target?: Window;
  now?: () => number;
}

const idOf = (e: KeyboardEvent): string => e.code || e.key;

function swallow(e: Event): void {
  e.preventDefault();
  e.stopImmediatePropagation();
}

export class InputGate {
  private closed = false;
  /** Key that opened the gate: ignored until it is released. */
  private held: string | null = null;
  private quietUntil = 0;
  /** The rest of the click that opened the gate. */
  private swallowClick = false;
  private from = { x: 0, y: 0, at: Number.NEGATIVE_INFINITY };
  private readonly target: Window;
  private readonly now: () => number;

  constructor(private readonly options: InputGateOptions) {
    this.target = options.target ?? window;
    this.now = options.now ?? (() => performance.now());
  }

  /** Attach before anything else listens in the capture phase. Returns the cleanup. */
  start(): () => void {
    const listeners: [string, (e: never) => void][] = [
      ["keydown", this.onKeyDown],
      ["keyup", this.onKeyUp],
      ["pointermove", this.onPointerMove],
      ["pointerdown", this.onPointerDown],
      ...["pointerup", "mousedown", "mouseup", "click"].map((type): [string, (e: Event) => void] => [
        type,
        this.onClickRest,
      ]),
    ];
    for (const [type, listener] of listeners) {
      this.target.addEventListener(type, listener as EventListener, { capture: true });
    }
    return () => {
      for (const [type, listener] of listeners) {
        this.target.removeEventListener(type, listener as EventListener, { capture: true });
      }
    };
  }

  close(): void {
    this.closed = true;
    this.held = null;
    this.swallowClick = false;
    this.from.at = Number.NEGATIVE_INFINITY;
  }

  /**
   * Lets everything through again, e.g. because the menu came back on its own. `quiet`: another device brought it
   * back; the same input may still arrive here as a key press.
   */
  open(quiet = false): void {
    if (quiet && this.closed) this.quietUntil = this.now() + INPUT_GATE_QUIET_MS;
    this.closed = false;
  }

  /**
   * The menu was asked for from outside (phone, Home Assistant, a colour key). The same input may arrive as a key
   * press a moment later and must not act a second time.
   */
  reveal(): void {
    if (!this.closed) return;
    this.quietUntil = this.now() + INPUT_GATE_QUIET_MS;
    this.unlock();
    this.options.onActivity?.();
  }

  /** New press on a gamepad, which raises no DOM events. `true`: ignore it until everything is released. */
  press(): boolean {
    this.options.onActivity?.();
    if (!this.closed) return this.now() < this.quietUntil;
    this.unlock();
    return true;
  }

  private unlock(): void {
    this.closed = false;
    this.options.onReveal();
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    const now = this.now();
    const id = idOf(e);
    if (this.closed && e.repeat) {
      // Held since before the gate closed, e.g. the key that started the screensaver.
      swallow(e);
      return;
    }
    if (this.closed) {
      this.held = id;
      this.quietUntil = now + INPUT_GATE_QUIET_MS;
      swallow(e);
      this.unlock();
    } else if (this.held === id && (e.repeat || now < this.quietUntil)) {
      this.quietUntil = now + INPUT_GATE_QUIET_MS;
      swallow(e);
    } else if (this.held === null && now < this.quietUntil) {
      swallow(e);
    } else {
      this.held = null;
      this.quietUntil = 0;
    }
    this.options.onActivity?.();
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    if (this.closed) swallow(e);
    if (this.held !== idOf(e)) return;
    this.held = null;
    this.quietUntil = 0;
    swallow(e);
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    const now = this.now();
    if (now - this.from.at > POINTER_WINDOW_MS) {
      this.from = { x: e.clientX, y: e.clientY, at: now };
      return;
    }
    if (Math.hypot(e.clientX - this.from.x, e.clientY - this.from.y) < POINTER_THRESHOLD_PX) return;
    this.from = { x: e.clientX, y: e.clientY, at: now };
    if (this.closed) this.unlock();
    this.options.onActivity?.();
  };

  private readonly onPointerDown = (e: PointerEvent): void => {
    this.swallowClick = this.closed;
    if (this.closed) {
      swallow(e);
      this.unlock();
    }
    this.options.onActivity?.();
  };

  private readonly onClickRest = (e: Event): void => {
    if (!this.swallowClick) return;
    swallow(e);
    if (e.type === "click") this.swallowClick = false;
  };
}
