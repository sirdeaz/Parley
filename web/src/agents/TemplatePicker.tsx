import { templates, type TemplateId } from "./templates";

export function TemplatePicker({ value, onChange }: { value: TemplateId; onChange: (id: TemplateId) => void }) {
  return (
    <div className="flex flex-col gap-2" role="group" aria-label="Setup template">
      <div className="pl-cap">Choose a setup guide</div>
      {templates.map((template) => (
        <button key={template.id} type="button" aria-label={template.label} aria-pressed={value === template.id}
          className={`pl-card flex flex-col gap-1 px-3 py-2.5 text-left ${value === template.id ? "border-primary" : ""}`}
          onClick={() => onChange(template.id)}>
          <span className="font-semibold text-sm">{template.label}</span>
          <span className="text-body-sm text-muted-foreground">{template.description}</span>
        </button>
      ))}
      <div className="pl-cap">More guided templates will follow. Other harnesses can connect with manual setup today.</div>
    </div>
  );
}
