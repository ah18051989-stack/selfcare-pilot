// ===== القائمة الجانبية على الموبايل =====
document.addEventListener('click', function (e) {
  var toggle = e.target.closest('[data-nav-toggle]');
  if (toggle) {
    document.body.classList.toggle('nav-open');
    return;
  }
  // choosing an item closes the mobile menu
  if (e.target.closest('#sidebar a')) {
    document.body.classList.remove('nav-open');
    return;
  }
  var inSidebar = e.target.closest('#sidebar');
  if (!inSidebar && document.body.classList.contains('nav-open')) {
    document.body.classList.remove('nav-open');
  }
});

// ===== سعر الخدمة عند مقدم الخدمة المختار =====
document.addEventListener('DOMContentLoaded', function () {
  var service = document.getElementById('service_id');
  var provider = document.getElementById('provider_id');
  var hint = document.getElementById('service-hint');
  var providerHint = document.getElementById('provider-hint');
  var matrixEl = document.getElementById('price-matrix');
  var matrix = {};
  if (matrixEl) { try { matrix = JSON.parse(matrixEl.textContent || '{}'); } catch (err) { matrix = {}; } }

  function fmt(piasters) {
    return (Number(piasters) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ج.م';
  }

  function render() {
    if (!service || !hint) return;
    var opt = service.options[service.selectedIndex];
    if (!opt || !opt.value) { hint.textContent = ''; if (providerHint) providerHint.textContent = ''; return; }
    var share = opt.getAttribute('data-share');
    var cap = opt.getAttribute('data-cap');
    var contract = opt.getAttribute('data-price-raw');
    var chosen = provider && provider.value ? (matrix[opt.value] || {})[provider.value] : null;
    var price = chosen || contract;
    var parts = ['سعر مقدم الخدمة: ' + fmt(price)];
    if (chosen && String(chosen) !== String(contract)) parts.push('(سعر التعاقد العام: ' + fmt(contract) + ')');
    parts.push('نسبة التحمل: ' + share);
    if (cap && cap !== '-') parts.push('سقف التحمل: ' + cap);
    hint.textContent = parts.join(' — ');
    if (providerHint) {
      providerHint.textContent = provider && provider.value
        ? (chosen ? 'السعر ده من قائمة أسعار مقدم الخدمة المختار.' : 'مقدم الخدمة ده مش عنده سعر خاص، فبيتحسب بسعر التعاقد العام.')
        : '';
    }
  }

  if (service) service.addEventListener('change', render);
  if (provider) provider.addEventListener('change', render);
  render();
});


// ===== Keep wide tables inside their own scroller so the page never scrolls sideways =====
document.addEventListener('DOMContentLoaded', function () {
  var tables = document.querySelectorAll('table');
  for (var i = 0; i < tables.length; i += 1) {
    var t = tables[i];
    if (t.closest('.table-wrap')) continue;
    var wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    t.parentNode.insertBefore(wrap, t);
    wrap.appendChild(t);
  }
});


// ===== Account menu (name, role, sign out) =====
document.addEventListener('click', function (e) {
  var trigger = e.target.closest('[data-user-menu]');
  var menu = document.getElementById('user-menu');
  if (!menu) return;
  if (trigger) {
    var open = menu.hidden;
    menu.hidden = !open;
    trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    return;
  }
  if (!menu.hidden && !e.target.closest('#user-menu')) {
    menu.hidden = true;
    var t = document.querySelector('[data-user-menu]');
    if (t) t.setAttribute('aria-expanded', 'false');
  }
});
