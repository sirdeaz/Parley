import { Choice } from "./parts";
import { templates } from "./templates";

export function TemplatePicker({ value, onChange }: { value: string | null; onChange: (id: string) => void }) {
  return (
    <div className="flex flex-col gap-2">
      <h2 className="pl-h">Which app is it?</h2>
      <Choice label="Which app is it?" value={value} options={templates.map((t) => [t.id, t.label])} onChange={onChange} />
    </div>
  );
}
