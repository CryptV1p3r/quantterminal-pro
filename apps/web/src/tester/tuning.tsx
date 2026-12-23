import type { StrategySpec } from '@quantterminal/quant-wasm/strategy';

/** Values the user moved parameters to, by name. */
export type Tuning = Readonly<Record<string, number>>;
type Params = NonNullable<StrategySpec['params']>;

/** `spec` with its parameters at the values of `tuning`; the same object when that changes nothing. */
export function tune(spec: StrategySpec, tuning: Tuning): StrategySpec {
  const moved = Object.entries(spec.params ?? {}).filter(([name, def]) => tuning[name] !== undefined && tuning[name] !== def.default);
  if (moved.length === 0) return spec;
  return { ...spec, params: { ...spec.params, ...Object.fromEntries(moved.map(([name, def]) => [name, { ...def, default: tuning[name] ?? def.default }])) } };
}

/** One parameter of a strategy over the range it declares. */
export function SliderRow({ name, def, value, onChange }: { name: string; def: Params[string]; value: number; onChange: (value: number) => void }) {
  return (
    <label className="flex min-h-7 items-center gap-2 phone:min-h-10">
      <span className="w-20 shrink-0 truncate text-ink-muted phone:w-24">{name}</span>
      <input type="range" data-testid={`strategy-param-${name}`} className="h-6 min-w-0 flex-1 accent-ink phone:h-10" min={def.min} max={def.max} step={def.step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="tnum w-10 shrink-0 text-right">{value}</span>
    </label>
  );
}
