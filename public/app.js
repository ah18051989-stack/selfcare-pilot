// سكربت صغير: يعرض سعر التعاقد ونسبة التحمل لما المشترك يختار الخدمة
document.addEventListener('change', function (e) {
  var el = e.target;
  if (!el || el.id !== 'service_id') return;
  var box = document.getElementById('service-hint');
  if (!box) return;
  var opt = el.options[el.selectedIndex];
  if (!opt || !opt.value) { box.textContent = ''; return; }
  var price = opt.getAttribute('data-price');
  var share = opt.getAttribute('data-share');
  var cap = opt.getAttribute('data-cap');
  var parts = ['سعر التعاقد: ' + price, 'نسبة التحمل: ' + share];
  if (cap && cap !== '-') parts.push('سقف التحمل للوثيقة: ' + cap);
  box.textContent = parts.join(' — ');
});
