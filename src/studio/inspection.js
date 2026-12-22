import failures from '../../docs/visuals/vision-report-failures.png?inline';

// Frozen P6 results from docs/VISION_REPORT.md. These are offline counts, never live production data.
const samples = [
  { piece: 'P71', kind: '實心', key: 'solid-071' },
  { piece: 'P77', kind: '實心', key: 'solid-077' },
  { piece: 'P71', kind: '點刻', key: 'dot-071' },
];
const levels = [[200, 200, 198], [200, 200, 199], [200, 197, 194], [164, 132, 63], [19, 3, 0]];
const measures = ['微碼讀對', '序號讀對', '一致放行'];
function crop(i) {
  return `<span class="crop"><img src="${failures}" style="transform:translateX(${-i * 100 / 3}%)" alt="L2 ${samples[i].kind}微碼與 ${samples[i].piece} 序號"></span>`;
}

export function inspection(i, measure) {
  const sample = samples[i];
  return `<section class="inspect">
    <div class="panel scope">
      <div class="panel-title"><h2>影像複判</h2><span class="code">L2 / ${sample.key.toUpperCase()}</span></div>
      <div class="scanner">
        <div class="sample">${crop(i)}
          <div class="roi serial"><b>OCR · 漏讀</b></div><div class="roi dm"><b>DM · 已讀取</b></div>
        </div>
        <span class="code">合成樣本 · 示意框</span>
      </div>
      <div class="film">${samples.map((s, n) => `<button data-sample="${n}" aria-pressed="${i === n}">${crop(n)}<span>${s.piece}<small>${s.kind}微碼</small></span></button>`).join('')}</div>
    </div>
    <div class="inspection-side">
      <section class="panel decision">
        <div class="panel-title"><h2>身分核對</h2><b class="flag late">未放行</b></div>
        <dl class="details">
          <dt>預期工件</dt><dd>${sample.piece}</dd>
          <dt>Data Matrix</dt><dd class="good">${sample.piece} · 讀對</dd>
          <dt>表面序號 OCR</dt><dd class="late">未讀出</dd>
        </dl>
        <p>序號無法確認。依模擬規則先重讀，仍無法辨識時停線，交由人員複判。</p>
      </section>
      <section class="panel levels">
        <div class="panel-title"><h2>影像劣化測試</h2><small>各級 200 張</small></div>
        <div class="segments">${measures.map((m, n) => `<button data-measure="${n}" aria-pressed="${measure === n}">${m}</button>`).join('')}</div>
        ${levels.map((values, n) => `<div class="level"><b>L${n}</b><span><i style="width:${values[measure] / 2}%"></i></span><b>${values[measure] / 2}%</b></div>`).join('')}
      </section>
    </div>
    <section class="panel benchmarks">
      <h2>辨識驗收<small>P6 · 離線資料</small></h2>
      ${[['合成微碼 L0–L2','600','600'],['合成序號 L0–L2','597','600'],['合成錯件誤放行','0','2,600'],['手機實拍讀對','94','199'],['金屬雷雕讀對','8','35']].map(([label, n, total]) => `<div><span>${label}</span><b>${n} <small>/ ${total}</small></b></div>`).join('')}
    </section>
  </section>`;
}
