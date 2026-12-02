import { Directive, ElementRef, Input, NgZone, OnDestroy, OnInit, inject } from '@angular/core';

/**
 * Tilts a blister pack toward the pointer and moves its shine with it.
 *
 * Writes CSS variables on the host, read by the pack styles:
 *   --rx / --ry  rotation in degrees      --mx / --my  pointer position in % (shine centre)
 *   --hover      0..1, eased in and out
 * Runs outside Angular (no change detection per frame) and does nothing under reduced motion.
 * `packTiltMax` sets the strongest tilt in degrees (small in the grid, bigger in the viewer).
 */
@Directive({ selector: '[packTilt]', standalone: true })
export class PackTiltDirective implements OnInit, OnDestroy {
  @Input() packTiltMax = 8;

  private readonly el = inject(ElementRef<HTMLElement>);
  private readonly zone = inject(NgZone);
  private target = { rx: 0, ry: 0, mx: 50, my: 50, h: 0 };
  private cur = { ...this.target };
  private raf = 0;
  private off: (() => void)[] = [];

  ngOnInit(): void {
    if (typeof window === 'undefined' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const host = this.el.nativeElement;
    this.zone.runOutsideAngular(() => {
      const move = (e: PointerEvent) => {
        const r = host.getBoundingClientRect();
        const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
        const y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
        this.target = { rx: (0.5 - y) * 2 * this.packTiltMax, ry: (x - 0.5) * 2 * this.packTiltMax, mx: x * 100, my: y * 100, h: 1 };
        this.kick();
      };
      const leave = () => { this.target = { rx: 0, ry: 0, mx: 50, my: 50, h: 0 }; this.kick(); };
      host.addEventListener('pointermove', move);
      host.addEventListener('pointerdown', move);
      host.addEventListener('pointerleave', leave);
      host.addEventListener('pointercancel', leave);
      this.off.push(() => {
        host.removeEventListener('pointermove', move);
        host.removeEventListener('pointerdown', move);
        host.removeEventListener('pointerleave', leave);
        host.removeEventListener('pointercancel', leave);
      });
    });
  }

  private kick(): void {
    if (!this.raf) this.raf = requestAnimationFrame(() => this.step());
  }

  private step(): void {
    this.raf = 0;
    const k = 0.18;
    let moving = false;
    for (const key of Object.keys(this.target) as (keyof typeof this.target)[]) {
      const d = this.target[key] - this.cur[key];
      this.cur[key] += d * k;
      if (Math.abs(d) > 0.01) moving = true;
    }
    const s = this.el.nativeElement.style;
    s.setProperty('--rx', `${this.cur.rx.toFixed(2)}deg`);
    s.setProperty('--ry', `${this.cur.ry.toFixed(2)}deg`);
    s.setProperty('--mx', `${this.cur.mx.toFixed(1)}%`);
    s.setProperty('--my', `${this.cur.my.toFixed(1)}%`);
    s.setProperty('--hover', this.cur.h.toFixed(3));
    if (moving) this.kick();
  }

  ngOnDestroy(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.off.forEach((f) => f());
  }
}
