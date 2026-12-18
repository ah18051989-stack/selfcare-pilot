/* Wide tables: on a narrow screen every row becomes a card with its own labels,
   so nothing is clipped and there is no sideways scrolling. The labels come from the
   table's own header row, so a view does not have to repeat them in every cell. */
(function () {
  var CARD_MAX = 900;

  function labelFor(table, index) {
    var heads = table.tHead ? table.tHead.rows[0] : null;
    if (!heads) return '';
    var seen = 0;
    for (var i = 0; i < heads.cells.length; i += 1) {
      var span = heads.cells[i].colSpan || 1;
      if (index >= seen && index < seen + span) return heads.cells[i].textContent.trim();
      seen += span;
    }
    return '';
  }

  function apply(table) {
    var rows = table.tBodies.length ? table.tBodies[0].rows : [];
    for (var r = 0; r < rows.length; r += 1) {
      var cells = rows[r].cells;
      var col = 0;
      for (var c = 0; c < cells.length; c += 1) {
        var cell = cells[c];
        if (cell.dataset.label) col += cell.colSpan || 1;
        if (!cell.dataset.label) {
          var label = labelFor(table, col);
          if (label) cell.dataset.label = label;
        }
        col += cell.colSpan || 1;
      }
    }
  }

  function wrapBareTables() {
    var all = document.querySelectorAll('table');
    for (var i = 0; i < all.length; i += 1) {
      var t = all[i];
      if (t.closest('.table-wrap')) continue;
      var wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      t.parentNode.insertBefore(wrap, t);
      wrap.appendChild(t);
    }
  }

  function refresh() {
    wrapBareTables();
    var wide = window.innerWidth <= CARD_MAX;
    var tables = document.querySelectorAll('.table-wrap table, table.table');
    for (var i = 0; i < tables.length; i += 1) {
      var table = tables[i];
      var columns = table.tHead && table.tHead.rows[0] ? table.tHead.rows[0].cells.length : 0;
      if (columns < 3) { table.classList.remove('table-cards'); continue; }
      apply(table);
      table.classList.toggle('table-cards', wide);
      var wrap = table.closest('.table-wrap');
      if (wrap) wrap.classList.toggle('is-cards', wide);
    }
  }

  document.addEventListener('DOMContentLoaded', refresh);
  var timer = null;
  window.addEventListener('resize', function () {
    clearTimeout(timer);
    timer = setTimeout(refresh, 150);
  });
  if (document.readyState !== 'loading') refresh();
})();
