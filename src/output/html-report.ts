import { RealReturnResult } from '../types';

interface DatasetInput {
  pairName: string;
  results: RealReturnResult[];
}

function fmtUSDCompact(v: number): string {
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(0) + 'K';
  return v.toFixed(0);
}

// Compute APY excluding redemption: Supply * lev + (CRV + RSUP - Borrow) * (lev - 1)
function apyNoRedemption(r: RealReturnResult): number {
  const lev = r.maxLeverage;
  const levPrtNoRedmpn = r.crvRewardAPY + r.rsupEmissionsAPY - r.borrowAPY;
  return r.supplyAPY * lev + levPrtNoRedmpn * (lev - 1);
}

// Row definitions for the transposed table: rows=metrics, columns=weeks
const metricRows: { label: string; unit: string; cssClass?: string; extract: (r: RealReturnResult) => string }[] = [
  { label: 'Supply',         unit: '%',     extract: r => r.supplyAPY.toFixed(1) },
  { label: 'CRV',            unit: '%',     extract: r => r.crvRewardAPY.toFixed(1) },
  { label: 'RSUP',           unit: '%',     extract: r => r.rsupEmissionsAPY.toFixed(1) },
  { label: 'Borrow',         unit: '%',     extract: r => r.borrowAPY.toFixed(1) },
  { label: 'Redmpn',         unit: '%',     extract: r => r.redemptionLossRate.toFixed(1) },
  { label: 'LevPrt',         unit: '%',     extract: r => r.leveragedPortionAPY.toFixed(1) },
  { label: 'APY',            unit: '%',     cssClass: 'apy-row', extract: r => apyNoRedemption(r).toFixed(1) },
  { label: 'APY net redmpn', unit: '%',     cssClass: 'real-row', extract: r => r.realAPY.toFixed(1) },
  { label: 'TotBorw',        unit: 'USD', extract: r => fmtUSDCompact(r.context.totalBorrowUSD) },
  { label: 'CrvTVL',         unit: 'USD', extract: r => fmtUSDCompact(r.context.crvPoolTVL) },
  { label: 'RSUP Price',     unit: 'USD',   extract: r => r.context.rsupPrice.toFixed(1) },
  { label: 'FeeShr',         unit: '%',     extract: r => r.context.feeShare.toFixed(1) },
  { label: 'Pts',            unit: '#',     extract: r => String(r.dataPoints.interestRateSnapshots) },
];

// Protocol fee change dates (from redemption-fees analysis)
const FEE_CHANGE_DATES = [
  { date: '2025-07-17', label: 'Fee 0.5%→0.2%' },
  { date: '2026-02-07', label: 'Fee 0.2%→0.05%' },
];

export function generateHTMLReport(datasets: DatasetInput[]): string {
  const leverage = datasets[0]?.results[0]?.maxLeverage ?? 10;
  const levDisplay = Number.isInteger(leverage) ? leverage.toFixed(0) : leverage.toFixed(1);
  const levMinus1 = Number.isInteger(leverage - 1) ? (leverage - 1).toFixed(0) : (leverage - 1).toFixed(1);
  const generated = new Date().toISOString().split('T')[0];

  // Prepare JSON data for charts — include apyNoRedemption
  const chartData = datasets.map(ds => ({
    pairName: ds.pairName,
    labels: ds.results.map(r => r.period.start.toISOString().split('T')[0]),
    supplyAPY: ds.results.map(r => r.supplyAPY),
    crvRewardAPY: ds.results.map(r => r.crvRewardAPY),
    rsupEmissionsAPY: ds.results.map(r => r.rsupEmissionsAPY),
    borrowAPY: ds.results.map(r => r.borrowAPY),
    redemptionLossRate: ds.results.map(r => r.redemptionLossRate),
    leveragedPortionAPY: ds.results.map(r => r.leveragedPortionAPY),
    apyNoRedemption: ds.results.map(r => apyNoRedemption(r)),
    realAPY: ds.results.map(r => r.realAPY),
  }));

  // Build transposed table HTML for each dataset (rows=metrics, columns=weeks)
  const sectionsHTML = datasets.map((ds, i) => {
    const dateHeaders = ds.results.map(r => {
      const d = r.period.start.toISOString().split('T')[0];
      return d.slice(5);
    });

    const headerCells = dateHeaders.map(d => `<th>${d}</th>`).join('');

    const bodyRows = metricRows.map(metric => {
      const cls = metric.cssClass || '';
      const unitSuffix = metric.unit !== '#' ? ` (${metric.unit})` : '';
      const cells = ds.results.map(r => {
        const val = metric.extract(r);
        return cls ? `<td class="${cls}-td">${val}</td>` : `<td>${val}</td>`;
      }).join('');
      return `          <tr${cls ? ` class="${cls}"` : ''}>
            <th>${metric.label}${unitSuffix}</th>
${cells}
          </tr>`;
    }).join('\n');

    return `
      <section>
        <h2>${ds.pairName}</h2>
        <div class="chart-container">
          <canvas id="chart-${i}"></canvas>
        </div>
        <div class="table-container">
          <table>
            <thead>
              <tr>
                <th class="row-header"></th>
                ${headerCells}
              </tr>
            </thead>
            <tbody>
${bodyRows}
            </tbody>
          </table>
        </div>
      </section>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Resupply Time Series Analysis</title>
  <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/chartjs-plugin-annotation"></script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, monospace;
      background: #0d1117;
      color: #c9d1d9;
      padding: 24px;
      margin: 0 auto;
    }
    h1 { color: #58a6ff; margin-bottom: 8px; font-size: 1.5rem; }
    .subtitle { color: #8b949e; margin-bottom: 24px; font-size: 0.9rem; }
    h2 { color: #f0f6fc; margin: 32px 0 16px; font-size: 1.2rem; border-bottom: 1px solid #21262d; padding-bottom: 8px; }
    .chart-container { background: #161b22; border-radius: 8px; padding: 16px; margin-bottom: 16px; }
    canvas { width: 100% !important; }
    .table-container { overflow-x: auto; margin-bottom: 32px; }
    table { border-collapse: collapse; font-size: 0.75rem; font-family: 'SF Mono', 'Fira Code', monospace; }
    th { background: #161b22; color: #8b949e; padding: 4px 6px; text-align: right; white-space: nowrap; border-bottom: 2px solid #30363d; }
    th.row-header { text-align: left; min-width: 140px; position: sticky; left: 0; background: #161b22; z-index: 1; }
    thead th { text-align: center; font-size: 0.7rem; }
    tbody th { text-align: left; color: #8b949e; font-weight: 500; position: sticky; left: 0; background: #0d1117; z-index: 1; border-bottom: 1px solid #21262d; }
    td { padding: 3px 6px; text-align: right; white-space: nowrap; border-bottom: 1px solid #21262d; font-size: 0.7rem; }
    tr:hover td, tr:hover th { background: #161b22; }
    .apy-row td, .apy-row-td { font-weight: 600; color: #22c55e; }
    .apy-row th { color: #22c55e; }
    .real-row td, .real-row-td { font-weight: 600; color: #58a6ff; }
    .real-row th { color: #58a6ff; }
  </style>
</head>
<body>
  <h1>Resupply Time Series Analysis</h1>
  <p class="subtitle">
    Generated: ${generated} &middot; Leverage: ${levDisplay}x &middot;
    APY = Supply &times; ${levDisplay} + (CRV + RSUP &minus; Borrow) &times; ${levMinus1} &middot;
    APY net redmpn = Supply &times; ${levDisplay} + LevPrt &times; ${levMinus1} &middot;
    LevPrt = CRV + RSUP &minus; Borrow &minus; Redemption
    <br>Fee regime: 0.5% &rarr; 0.2% on 2025-07-17 &middot; 0.2% &rarr; 0.05% on 2026-02-07
  </p>
${sectionsHTML}

  <script>
    const chartData = ${JSON.stringify(chartData)};
    const leverage = ${leverage};
    const feeChangeDates = ${JSON.stringify(FEE_CHANGE_DATES)};

    const lineConfigs = [
      { key: 'supplyAPY',          label: 'Supply',          color: '#3b82f6', dash: [], width: 1.5 },
      { key: 'crvRewardAPY',       label: 'CRV',             color: '#22c55e', dash: [], width: 1.5 },
      { key: 'rsupEmissionsAPY',   label: 'RSUP',            color: '#a855f7', dash: [], width: 1.5 },
      { key: 'borrowAPY',          label: 'Borrow',          color: '#ef4444', dash: [], width: 1.5 },
      { key: 'redemptionLossRate', label: 'Redemption',      color: '#f97316', dash: [], width: 1.5 },
      { key: 'leveragedPortionAPY',label: 'LevPrt',          color: '#6b7280', dash: [5, 5], width: 1.5 },
      { key: 'apyNoRedemption',    label: 'APY',             color: '#22c55e', dash: [], width: 2.5 },
      { key: 'realAPY',            label: 'APY net redmpn',  color: '#58a6ff', dash: [], width: 2.5 },
    ];

    chartData.forEach((ds, i) => {
      const ctx = document.getElementById('chart-' + i).getContext('2d');

      // Build annotation lines for fee change dates that fall within chart range
      const annotations = {};
      feeChangeDates.forEach((fc, j) => {
        const idx = ds.labels.indexOf(fc.date);
        // Find closest label if exact date not in labels
        let labelIdx = idx;
        if (labelIdx === -1) {
          for (let k = 0; k < ds.labels.length; k++) {
            if (ds.labels[k] >= fc.date) { labelIdx = k; break; }
          }
          // If date falls after last label but within the chart period, snap to last label
          if (labelIdx === -1 && ds.labels.length > 0 && fc.date > ds.labels[ds.labels.length - 1]) {
            labelIdx = ds.labels.length - 1;
          }
        }
        if (labelIdx >= 0 && labelIdx < ds.labels.length) {
          annotations['feeChange' + j] = {
            type: 'line',
            xMin: labelIdx,
            xMax: labelIdx,
            borderColor: '#f59e0b',
            borderWidth: 2,
            borderDash: [6, 4],
            label: {
              display: true,
              content: fc.label,
              position: 'start',
              backgroundColor: '#f59e0b33',
              color: '#f59e0b',
              font: { size: 10 },
              padding: 3,
            }
          };
        }
      });

      new Chart(ctx, {
        type: 'line',
        data: {
          labels: ds.labels,
          datasets: lineConfigs.map(cfg => ({
            label: cfg.label,
            data: ds[cfg.key],
            borderColor: cfg.color,
            backgroundColor: cfg.color + '18',
            borderWidth: cfg.width,
            borderDash: cfg.dash,
            pointRadius: ds.labels.length > 30 ? 0 : 2,
            tension: 0.1,
            fill: false,
          })),
        },
        options: {
          responsive: true,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            title: { display: true, text: ds.pairName + ' \\u2014 APY Components (' + leverage + 'x)', color: '#c9d1d9' },
            tooltip: {
              callbacks: {
                label: function(ctx) { return ctx.dataset.label + ': ' + ctx.parsed.y.toFixed(2) + '%'; }
              }
            },
            legend: { labels: { color: '#8b949e', usePointStyle: true } },
            annotation: { annotations: annotations }
          },
          scales: {
            x: { ticks: { color: '#8b949e', maxRotation: 45 }, grid: { color: '#21262d' } },
            y: {
              title: { display: true, text: 'APY (%)', color: '#8b949e' },
              ticks: { color: '#8b949e', callback: function(v) { return v + '%'; } },
              grid: { color: '#21262d' }
            }
          }
        }
      });
    });
  </script>
</body>
</html>
`;
}
