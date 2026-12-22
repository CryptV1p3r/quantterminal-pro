import type { Check, Checks, ValidationReport } from '@quantterminal/quant-wasm/strategy';
import type { ReactNode } from 'react';

import { Histogram, LineChart, PairedBars } from '../ui/charts.tsx';
import { formatNumber, formatPercent } from '../ui/format.ts';
import { PALETTE } from '../ui/palette.ts';

const TITLES: Record<keyof Checks, string> = {
  walk_forward: '1. Walk-forward analysis',
  pbo: '2. Probability of backtest overfitting',
  deflated_sharpe: '3. Deflated Sharpe ratio',
  cost_stress: '4. Cost & slippage stress',
  sensitivity: '5. Parameter sensitivity surface',
  monte_carlo: '6. Monte Carlo trade resampling',
};

function Row({ label, value, gate }: { label: string; value: ReactNode; gate?: string }) {
  return (
    <div className="flex justify-between gap-2">
      <span className="text-ink-muted">{label}</span>
      <span className="tabular-nums">
        {value}
        {gate !== undefined && <span className="ml-1 text-ink-muted">({gate})</span>}
      </span>
    </div>
  );
}

function Card({ name, check, children }: { name: keyof Checks; check: Check<object>; children: ReactNode }) {
  return (
    <div
      data-testid="tester-check"
      data-check={name}
      data-passed={check.passed}
      className={`flex flex-col gap-1 rounded border p-2 ${check.passed ? 'border-up/50' : 'border-down/60'}`}
    >
      <div className="flex items-center justify-between">
        <span className="font-semibold">{TITLES[name]}</span>
        <span className={`rounded px-1.5 text-[12px] font-bold ${check.passed ? 'bg-up/20 text-up' : 'bg-down/20 text-down'}`}>
          {check.passed ? 'PASS' : 'FAIL'}
        </span>
      </div>
      {check.error !== undefined ? <span className="text-down">{check.error}</span> : children}
    </div>
  );
}

/** The six graduation checks of a validation report, each with its figures and gate. */
export function Diagnostics({ report }: { report: ValidationReport }) {
  const { checks } = report;
  const wfa = checks.walk_forward;
  const pbo = checks.pbo;
  const dsr = checks.deflated_sharpe;
  const stress = checks.cost_stress;
  const sens = checks.sensitivity;
  const mc = checks.monte_carlo;
  const worstPoints = [...(sens.points ?? [])].sort((a, b) => (b.drop ?? 0) - (a.drop ?? 0)).slice(0, 4);
  const ddMax = mc.bootstrap?.drawdown_histogram_max ?? 1;
  return (
    <div data-testid="tester-diagnostics" className="flex flex-col gap-2">
      <div
        data-testid="tester-verdict"
        data-passed={report.passed}
        className={`rounded px-2 py-1 font-semibold ${report.passed ? 'bg-up/15 text-up' : 'bg-down/15 text-down'}`}
      >
        {report.passed
          ? `All six checks passed: ${report.strategy_name} may graduate to live trading.`
          : `Not ready for live trading: ${report.failed.length} of 6 checks failed (${report.failed.join(', ')}).`}
        <span className="ml-2 font-normal text-ink-muted">
          {report.bars} bars · {report.trials} parameter trials · hash {report.strategy_hash.slice(0, 12)}…
        </span>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <Card name="walk_forward" check={wfa}>
          <Row label="Walk-forward efficiency" value={formatNumber(wfa.efficiency, 2)} gate={`> ${wfa.min_efficiency}`} />
          <Row label="Profitable OOS windows" value={`${formatPercent(wfa.profitable_windows, 0)} of ${wfa.windows?.length ?? 0}`} />
          <Row label="OOS Sharpe / return" value={`${formatNumber(wfa.oos_sharpe)} / ${formatPercent(wfa.oos_total_return)}`} />
          <PairedBars testId="wfa-windows" pairs={(wfa.windows ?? []).map((w) => [w.is_sharpe, w.oos_sharpe])} />
          <span className="text-[12px] text-ink-muted">In-sample (grey) vs out-of-sample (white) Sharpe per window</span>
        </Card>
        <Card name="pbo" check={pbo}>
          <Row label="PBO" value={formatPercent(pbo.pbo, 1)} gate={`< ${formatPercent(pbo.max_pbo, 0)}`} />
          <Row label="Trials × partitions" value={`${pbo.trials ?? 0} × ${pbo.partitions ?? 0} (${pbo.combinations ?? 0} splits)`} />
          <Row label="P(OOS loss) / slope" value={`${formatPercent(pbo.probability_of_loss, 1)} / ${formatNumber(pbo.degradation_slope)}`} />
          <Histogram
            testId="pbo-logits"
            counts={(pbo.logits ?? []).map((b) => b.count)}
            color={(i) => ((pbo.logits?.[i]?.hi ?? 0) <= 0 ? PALETTE.down : PALETTE.up)}
          />
          <span className="text-[12px] text-ink-muted">Logit of the IS-best trial's OOS rank (red: below median)</span>
        </Card>
        <Card name="deflated_sharpe" check={dsr}>
          <Row label="Sharpe (annualized)" value={formatNumber(dsr.sharpe_annualized)} />
          <Row label="Deflated Sharpe" value={formatNumber(dsr.deflated_sharpe)} gate={`> ${dsr.min_deflated_sharpe}`} />
          <Row label="p-value" value={formatNumber(dsr.p_value, 4)} gate={`< ${dsr.max_p_value}`} />
          <Row label="Expected max SR of trials" value={formatNumber(dsr.expected_max_sharpe, 4)} />
          <Row label="Skewness / kurtosis" value={`${formatNumber(dsr.skewness)} / ${formatNumber(dsr.kurtosis)}`} />
          <Row label="Trials / observations" value={`${dsr.trials ?? 0} / ${dsr.observations ?? 0}`} />
        </Card>
        <Card name="cost_stress" check={stress}>
          <table className="w-full text-left tabular-nums">
            <thead className="text-ink-muted">
              <tr>
                <th>Costs</th>
                <th>Delay</th>
                <th>Return</th>
                <th>Sharpe</th>
                <th>Max DD</th>
              </tr>
            </thead>
            <tbody>
              {(stress.scenarios ?? []).map((s) => (
                <tr key={`${s.cost_multiplier}-${s.latency_bars}`} className={s.gated ? '' : 'text-ink-muted'}>
                  <td>{s.cost_multiplier}×</td>
                  <td>{s.latency_bars} bar</td>
                  <td className={s.profitable ? 'text-up' : 'text-down'}>{formatPercent(s.total_return)}</td>
                  <td>{formatNumber(s.sharpe)}</td>
                  <td>{formatPercent(s.max_drawdown)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <span className="text-[12px] text-ink-muted">Gate: profitable in every gated scenario (greyed rows are shown, not gated)</span>
        </Card>
        <Card name="sensitivity" check={sens}>
          <Row label="Base Sharpe" value={formatNumber(sens.base_sharpe)} />
          <Row label="Worst drop" value={formatPercent(sens.worst_drop, 1)} gate={`≤ ${formatPercent(sens.max_drop, 0)}`} />
          <Row label="Neighbours" value={`${sens.points?.length ?? 0} (${sens.mode ?? ''}, ±10% and ±20%)`} />
          {worstPoints.map((p) => (
            <Row
              key={JSON.stringify(p.moves)}
              label={Object.entries(p.moves)
                .map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${Math.round(v * 100)}%`)
                .join(', ')}
              value={`${formatNumber(p.sharpe)} (${formatPercent(p.drop === null ? null : -p.drop, 1, true)})`}
            />
          ))}
        </Card>
        <Card name="monte_carlo" check={mc}>
          <Row label="Paths × trades" value={`${mc.paths ?? 0} × ${mc.trades ?? 0}`} />
          <Row label="Max DD p95 / p99 (bootstrap)" value={`${formatPercent(mc.bootstrap?.max_drawdown_p95)} / ${formatPercent(mc.bootstrap?.max_drawdown_p99)}`} gate={`p99 ≤ ${formatPercent(mc.max_drawdown_p99, 0)}`} />
          <Row label="Max DD p95 / p99 (reshuffle)" value={`${formatPercent(mc.reshuffle?.max_drawdown_p95)} / ${formatPercent(mc.reshuffle?.max_drawdown_p99)}`} />
          <Row
            label={`P(ruin: ${formatPercent(mc.ruin_drawdown, 0)} DD)`}
            value={`${formatPercent(mc.bootstrap?.ruin_probability, 2)} / ${formatPercent(mc.reshuffle?.ruin_probability, 2)}`}
            gate={`≤ ${formatPercent(mc.max_ruin_probability, 0)}`}
          />
          <Histogram
            testId="mc-drawdowns"
            counts={mc.bootstrap?.drawdown_histogram ?? []}
            markers={[
              { at: (mc.bootstrap?.max_drawdown_p95 ?? 0) / ddMax, color: '#f5a623', label: 'p95' },
              { at: (mc.bootstrap?.max_drawdown_p99 ?? 0) / ddMax, color: PALETTE.down, label: 'p99' },
            ]}
          />
        </Card>
      </div>
      <div className="flex items-center gap-2 text-ink-muted">
        Equity of the validated backtest
        <span className="tabular-nums text-ink">{formatPercent(report.backtest.total_return)}</span>
      </div>
      <LineChart testId="tester-equity" values={report.equity.map(([, e]) => e)} baseline={report.equity[0]?.[1] ?? 0} height={70} />
    </div>
  );
}
