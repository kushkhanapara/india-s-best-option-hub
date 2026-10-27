import { useId } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { DEFAULT_SIGNAL_SETTINGS, OR_CHOICES, type SignalSettings } from "@/lib/futures-screener/signals";

export function SignalSettingsPopover({ value, onChange }: { value: SignalSettings; onChange: (next: Partial<SignalSettings>) => void }) {
  const id = useId();
  // Ignore a half-typed value (empty or "0."), so the field does not snap back while typing.
  const set = (key: "k1" | "k2" | "lookback", raw: string) => {
    const n = Number(raw);
    if (raw !== "" && Number.isFinite(n)) onChange({ [key]: n });
  };
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm">
          <SlidersHorizontal aria-hidden="true" />
          Settings
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 space-y-3 text-body-sm">
        <div>
          <p className="font-semibold">Dual Thrust</p>
          <p className="text-muted-foreground">Triggers = today's open ± k × range of the last N sessions.</p>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <div className="space-y-1">
            <Label htmlFor={`${id}-k1`}>Buy k1</Label>
            <Input id={`${id}-k1`} type="number" inputMode="decimal" step={0.05} min={0.1} max={2} value={value.k1} onChange={(e) => set("k1", e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-k2`}>Sell k2</Label>
            <Input id={`${id}-k2`} type="number" inputMode="decimal" step={0.05} min={0.1} max={2} value={value.k2} onChange={(e) => set("k2", e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-n`}>Sessions</Label>
            <Input id={`${id}-n`} type="number" inputMode="numeric" step={1} min={1} max={5} value={value.lookback} onChange={(e) => set("lookback", e.target.value)} />
          </div>
        </div>
        <div className="space-y-1">
          <p className="font-semibold">Opening range from 09:15</p>
          <ToggleGroup
            type="single"
            size="sm"
            value={String(value.orMinutes)}
            onValueChange={(v) => v && onChange({ orMinutes: Number(v) as SignalSettings["orMinutes"] })}
            aria-label="Opening range length"
          >
            {OR_CHOICES.map((m) => (
              <ToggleGroupItem key={m} value={String(m)}>
                {m} min
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
        <p className="text-muted-foreground">SAR 0.02/0.2, MACD 12/26/9, RSI 14 and Bollinger 20 / 2σ on daily bars.</p>
        <Button variant="ghost" size="sm" onClick={() => onChange(DEFAULT_SIGNAL_SETTINGS)}>
          Reset to defaults
        </Button>
      </PopoverContent>
    </Popover>
  );
}
