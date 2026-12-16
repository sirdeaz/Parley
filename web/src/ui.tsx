// Parley design system primitives (shadcn-style, restyled with the Parley tokens).
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from "react";

type Variant = "primary" | "outline" | "ghost" | "reject";
const variants: Record<Variant, string> = {
  primary: "border-transparent bg-primary text-primary-foreground",
  outline: "border-input text-foreground hover:bg-muted",
  ghost: "border-transparent text-foreground hover:bg-muted",
  reject: "border-input text-destructive hover:bg-muted",
};

export function Button({ variant = "primary", small, className = "", ...p }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; small?: boolean }) {
  return (
    <button
      {...p}
      className={`inline-flex items-center justify-center gap-2 rounded-md border font-semibold
        transition-[background-color,transform] duration-160 ease-out active:scale-[.98] disabled:pointer-events-none disabled:opacity-50
        ${small ? "min-h-8 px-3 text-xs" : "min-h-11 px-4 text-label"} ${variants[variant]} ${className}`}
    />
  );
}

export function Field({ label, id, invalid, ...p }: InputHTMLAttributes<HTMLInputElement> & { label: string; id: string; invalid?: boolean }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-caption text-muted-foreground">{label}</label>
      <input
        id={id}
        aria-invalid={invalid || undefined}
        {...p}
        className={`box-border min-h-11 w-full rounded-sm border bg-background px-3 text-base text-foreground
          ${invalid ? "border-status-failed" : "border-input"} ${p.className ?? ""}`}
      />
    </div>
  );
}

export function Alert({ children }: { children: ReactNode }) {
  return <div role="alert" className="rounded-md border border-status-failed bg-status-failed-soft px-3 py-2.5 text-body-sm text-foreground">{children}</div>;
}

export function Note({ children, role }: { children: ReactNode; role?: string }) {
  return <div role={role} className="rounded-md border border-dashed border-border px-3 py-2.5 text-body-sm text-muted-foreground">{children}</div>;
}

export function Code({ children }: { children: ReactNode }) {
  return <div className="break-all rounded-sm border border-border bg-code-bg px-3 py-2 font-mono text-xs/[18px] text-foreground">{children}</div>;
}

export function Logo() {
  return (
    <div className="flex items-center gap-2.5 text-[22px] font-semibold">
      <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
        <path d="M8 4v24M24 4v24" stroke="var(--foreground)" strokeWidth="2.2" strokeLinecap="round" />
        <path d="M9 5.5 21.5 9.5 9 13.5z" fill="var(--primary)" />
        <path d="M23 14.5 10.5 18.5 23 22.5z" fill="var(--foreground)" />
      </svg>
      Parley
    </div>
  );
}

export function Heading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div>
      <h1 className="m-0 text-display">{title}</h1>
      {children && <p className="mt-1 mb-0 text-sm text-muted-foreground">{children}</p>}
    </div>
  );
}

export function Stepper({ value, onChange, min, max, unit = "", disabled, label }:
  { value: number; onChange: (v: number) => void; min: number; max: number; unit?: string; disabled?: boolean; label: string }) {
  return (
    <div className={`pl-stepper ${disabled ? "opacity-50" : ""}`} role="group" aria-label={label}>
      <button type="button" aria-label={`Decrease ${label}`} disabled={disabled || value <= min} onClick={() => onChange(value - 1)}>−</button>
      <b aria-live="polite">{value}{unit}</b>
      <button type="button" aria-label={`Increase ${label}`} disabled={disabled || value >= max} onClick={() => onChange(value + 1)}>+</button>
    </div>
  );
}

/** Sub-screen title bar. Back only on phones: on desktop the sidebar is the way back. */
export function Page({ title, onBack, children }: { title: string; onBack?: () => void; children: ReactNode }) {
  return (
    <div className="flex flex-col">
      <div className="pl-appbar">
        {onBack && <Button variant="ghost" className="-ml-3 w-11 !px-0 lg:hidden" aria-label="Back" onClick={onBack}>
          <svg className="pl-ico lg" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg></Button>}
        <div className="grow"><h1 className="m-0 text-title">{title}</h1></div>
      </div>
      <div className="flex flex-col gap-3 px-4 pb-6">{children}</div>
    </div>
  );
}
