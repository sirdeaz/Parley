// Parley design system primitives (shadcn-style, restyled with the Parley tokens).
import { useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from "react";
import { Icon } from "./icons";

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

/** navigator.clipboard is absent over plain HTTP away from localhost; the deprecated execCommand still copies there. */
async function copyText(value: string) {
  try { await navigator.clipboard.writeText(value); return true; } catch { /* the older way, below */ }
  const back = document.activeElement as HTMLElement | null;
  const box = document.createElement("textarea");
  box.value = value;
  box.readOnly = true; // keeps a phone's keyboard down
  box.className = "fixed top-0 opacity-0";
  document.body.append(box);
  box.select();
  try { return document.execCommand("copy"); } catch { return false; } finally { box.remove(); back?.focus(); }
}

/** `copied` is null until a copy of `of` was tried, so a new value never reads as already copied. */
export function useCopy(of: string) {
  const [last, setLast] = useState<{ of: string; ok: boolean } | null>(null);
  const copied = last?.of === of ? last.ok : null;
  return [copied, async (value: string) => setLast({ of, ok: await copyText(value) })] as const;
}

export function CopyFailed({ next = "Select the text and copy it." }: { next?: string }) {
  return <div className="pl-cap" role="status">Copying did not work in this browser. {next}</div>;
}

/** Full-width copy button for a value shown above it. */
export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, copy] = useCopy(value);
  return (
    <>
      <Button onClick={() => copy(value)}><Icon name="copy" />{copied ? "Copied" : label}</Button>
      {copied === false && <CopyFailed />}
    </>
  );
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

/** A value Parley shows once, with its copy button. */
export function Secret({ title, value, note }: { title: string; value: string; note: string }) {
  return (
    <div className="pl-secret flex flex-col gap-2">
      <div className="flex items-center justify-between"><b className="text-sm">{title}</b><Icon name="key" /></div>
      <div className="pl-payload break-all select-all">{value}</div>
      <div className="pl-cap">{note}</div>
      <CopyButton value={value} />
    </div>
  );
}
