// 一份文件只有一個場景與批次時鐘。所有路由只切換現有面板的可見性。
const pages = {
  A: ['command', 'LINE OVERVIEW', '產線總覽'],
  B: ['mission', 'PRODUCTION PLANNING', '產線規劃與排程比較'],
  C: ['blueprint', 'ENGINEERING LAYOUT', '工程藍圖'],
  D: ['vision', 'VISION INSPECTION', '視覺品管'],
  E: ['wall', 'SHOP FLOOR', '現場看板'],
};

export function resolvePage(hash, section) {
  const name = hash.replace(/^#/, '');
  const key = Object.keys(pages).find(k => name.toUpperCase() === k || pages[k][0] === name);
  const view = key ?? (Object.hasOwn(pages, section) ? section : 'A');
  const [id, caption, title] = pages[view];
  return { view, id, caption, title, anchor: !key && section ? name : null };
}

export function mountNavigation(onChange) {
  const links = [...document.querySelectorAll('.main-nav [data-view]')];
  const panels = [...document.querySelectorAll('main > [data-pages]')];
  const title = document.getElementById('command-title');
  function show(hash) {
    const target = document.getElementById(hash.slice(1));
    const page = resolvePage(hash, target?.closest('[data-pages]')?.dataset.pages);
    document.body.dataset.view = page.view;
    title.textContent = page.title;
    document.title = 'Agent Factory · ' + page.title;
    document.getElementById('page-caption').textContent = page.caption;
    for (const el of panels) el.hidden = !el.dataset.pages.includes(page.view);
    for (const link of links) {
      if (link.dataset.view === page.view) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    onChange(page.view);
    if (page.anchor) target.scrollIntoView({block:'start'});
    else window.scrollTo(0, 0);
    if (document.activeElement?.closest('[hidden]')) title.focus({preventScroll:true});
  }
  function go(hash) {
    if (location.hash !== hash) history.pushState(null, '', hash);
    show(hash);
  }
  document.addEventListener('click', event => {
    const link = event.target.closest('a[href^="#"]');
    if (!link || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    if (link.matches('.top-status') && !document.getElementById('stop-panel').hidden) {
      document.getElementById('stop-panel').scrollIntoView({block:'start'});
      return;
    }
    go(link.hash);
  });
  window.addEventListener('hashchange', () => show(location.hash));
  show(location.hash);
  return { go };
}
