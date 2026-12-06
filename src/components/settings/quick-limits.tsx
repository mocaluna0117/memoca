"use client";

import { useId, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { type QuickLimit, QUICK_LIMITS, setQuickLimit, useQuickLimit } from "@/lib/quick/limits";

/**
 * One of the quick note's limits, as a number typed in: kept as it is left
 * (Enter, or the field let go of), within its bounds, and shown as kept.
 */
function LimitRow({ kind, label, unit }: { kind: QuickLimit; label: string; unit: string }) {
  const id = useId();
  const kept = useQuickLimit(kind);
  const [typed, setTyped] = useState(String(kept));
  // Changed in another window meanwhile: shown as it is now. Adjusted while
  // rendering, as a value derived from what is kept, not in an effect.
  const [shown, setShown] = useState(kept);
  if (kept !== shown) {
    setShown(kept);
    setTyped(String(kept));
  }
  const { min, max } = QUICK_LIMITS[kind];
  const keep = () => setTyped(String(setQuickLimit(kind, typed.trim() === "" ? kept : typed)));
  return (
    <div className="flex items-center gap-2">
      <Label htmlFor={id} className="w-40 shrink-0 font-normal">
        {label}
      </Label>
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        onBlur={keep}
        onKeyDown={(event) => {
          if (event.key === "Enter") keep();
        }}
        className="w-24"
      />
      <span className="text-sm text-muted-foreground">
        {unit}（{min}〜{max}）
      </span>
    </div>
  );
}

/** How many images one quick note takes, and how many tabs it keeps open, on this device. */
export function QuickLimits() {
  return (
    <div className="space-y-2">
      <LimitRow kind="images" label="1 つの即席メモの画像" unit="枚まで" />
      <LimitRow kind="tabs" label="開いておけるタブ" unit="個まで" />
    </div>
  );
}
