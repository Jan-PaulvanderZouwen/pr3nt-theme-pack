// Beheer: zoeken, tabbladen, offerte-editor, opslaan-balk en kleine gemakken. De pagina's werken ook zonder dit script.
(function () {
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function money(value) {
    var number = Number(String(value || '').replace(/\s/g, '').replace('€', '').replace(',', '.'));
    return isFinite(number) ? number : 0;
  }
  function euro(value) {
    return '€ ' + value.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  // Versturen afbreken en de knop (die portal.js al op 'bezig' zette) weer vrijgeven
  function cancel(event, form) {
    event.preventDefault();
    event.stopImmediatePropagation();
    setTimeout(function () {
      form.querySelectorAll('button.is-busy').forEach(function (button) {
        button.disabled = false;
        button.classList.remove('is-busy');
        button.removeAttribute('aria-busy');
      });
    }, 20);
  }

  // Meldingen die via de URL binnenkomen niet opnieuw tonen bij verversen
  if (window.history && window.history.replaceState && /[?&](deleted|moved|media|published|name)=/.test(window.location.search)) {
    var cleanUrl = new URL(window.location.href);
    ['deleted', 'moved', 'media', 'published', 'name', 'saved'].forEach(function (key) { cleanUrl.searchParams.delete(key); });
    window.history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
  }

  // ---------- Orderoverzicht: tabbladen en zoeken ----------
  var list = document.querySelector('[data-order-list]');
  if (list) {
    var rows = Array.prototype.slice.call(list.querySelectorAll('.order-row[data-groups]'));
    var tabs = Array.prototype.slice.call(document.querySelectorAll('[data-tab]'));
    var search = document.querySelector('[data-search-input]');
    var empty = list.querySelector('[data-order-empty]');
    var current = (tabs.filter(function (tab) { return tab.getAttribute('aria-selected') === 'true'; })[0] || {}).dataset;
    var tab = current ? current.tab : 'actief';

    var apply = function () {
      var query = search ? search.value.trim().toLowerCase() : '';
      var shown = 0;
      rows.forEach(function (row) {
        var groups = ' ' + row.getAttribute('data-groups') + ' ';
        // Tijdens zoeken door alle orders, ook afgeronde
        var match = query ? row.getAttribute('data-search').indexOf(query) !== -1 : groups.indexOf(' ' + tab + ' ') !== -1;
        row.hidden = !match;
        if (match) shown += 1;
      });
      if (empty) empty.hidden = shown > 0;
    };

    var select = function (key, push) {
      tab = key;
      tabs.forEach(function (item) { item.setAttribute('aria-selected', String(item.dataset.tab === key)); });
      if (search) search.value = '';
      apply();
      if (push && window.history && window.history.replaceState) window.history.replaceState(null, '', '/admin' + (key === 'actief' ? '' : '?tab=' + key));
    };

    tabs.forEach(function (item) {
      item.addEventListener('click', function (event) { event.preventDefault(); select(item.dataset.tab, true); });
    });
    document.querySelectorAll('[data-tab-link]').forEach(function (link) {
      link.addEventListener('click', function (event) {
        var key = link.getAttribute('data-tab-link');
        if (!tabs.some(function (item) { return item.dataset.tab === key; })) return;
        event.preventDefault();
        select(key, true);
        var panel = document.querySelector('.orders');
        if (panel) panel.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
      });
    });
    if (search) search.addEventListener('input', apply);
  }

  // Sneltoetsen: / zoekt, Esc wist, Ctrl/Cmd + S slaat op
  document.addEventListener('keydown', function (event) {
    var target = event.target;
    var typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
    var searchInput = document.querySelector('[data-search-input]');
    if (event.key === '/' && !typing && searchInput) {
      event.preventDefault();
      searchInput.focus();
    }
    if (event.key === 'Escape' && target === searchInput) {
      searchInput.value = '';
      searchInput.dispatchEvent(new Event('input'));
      searchInput.blur();
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      var form = document.querySelector('[data-dirty-form]');
      if (!form) return;
      event.preventDefault();
      if (form.requestSubmit) form.requestSubmit(); else form.submit();
    }
  });

  // Telwerk in de takenkaarten
  if (!reduceMotion) {
    document.querySelectorAll('[data-count-int]').forEach(function (el) {
      var target = Number(el.getAttribute('data-count-int'));
      if (!target || target < 2) return;
      var start = null;
      var step = function (time) {
        if (!start) start = time;
        var progress = Math.min((time - start) / 600, 1);
        el.textContent = String(Math.round(target * (1 - Math.pow(1 - progress, 3))));
        if (progress < 1) requestAnimationFrame(step);
      };
      el.textContent = '0';
      requestAnimationFrame(step);
    });
  }

  // ---------- Offerte-editor ----------
  var lines = document.querySelector('[data-lines]');
  var totals = document.querySelector('.totals');
  var saveForm = document.getElementById('quote-form');
  var saveLabel = document.querySelector('[data-save-label]');

  function recalc() {
    if (!lines) return;
    var sub = 0;
    lines.querySelectorAll('[data-line]').forEach(function (row) {
      var qtyInput = row.querySelector('[name="lineQty"]');
      var unitInput = row.querySelector('[name="lineUnit"]');
      var unit = money(unitInput.value);
      var qty = qtyInput.value.trim() ? money(qtyInput.value) : (unit ? 1 : 0);
      var line = qty * unit;
      sub += line;
      var out = row.querySelector('[data-line-total]');
      if (out) out.textContent = line ? euro(line) : '';
    });
    if (totals) {
      var rate = money(totals.getAttribute('data-vat')) / 100;
      var vat = Math.round(sub * rate * 100) / 100;
      var set = function (key, value) {
        var el = totals.querySelector('[data-sum="' + key + '"]');
        if (!el) return;
        var text = euro(value);
        if (el.textContent !== text) {
          el.textContent = text;
          if (!reduceMotion) { el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
        }
      };
      set('sub', Math.round(sub * 100) / 100);
      set('vat', vat);
      set('total', Math.round((sub + vat) * 100) / 100);
    }
    if (saveForm && saveLabel) {
      var willMail = saveForm.getAttribute('data-sent') !== '1' && saveForm.getAttribute('data-paid') !== '1' && sub > 0;
      saveLabel.textContent = willMail ? 'Opslaan en offerte mailen' : 'Opslaan';
    }
  }

  function addLine(values) {
    var template = document.getElementById('qline-template');
    if (!lines || !template) return null;
    var row = template.content.firstElementChild.cloneNode(true);
    if (values) {
      row.querySelector('[name="lineLabel"]').value = values[0] || '';
      row.querySelector('[name="lineDescription"]').value = values[1] || '';
      row.querySelector('[name="lineQty"]').value = values[2] || '';
      row.querySelector('[name="lineUnit"]').value = values[3] || '';
    }
    lines.appendChild(row);
    return row;
  }

  function isEmptyLine(row) {
    return Array.prototype.every.call(row.querySelectorAll('input'), function (input) { return !input.value.trim(); });
  }

  if (lines) {
    lines.addEventListener('input', function (event) {
      if (event.target.classList.contains('needs') && event.target.value.trim()) event.target.classList.remove('needs');
      recalc();
    });
    document.addEventListener('click', function (event) {
      if (event.target.closest('[data-add-line]')) {
        var row = addLine();
        if (row) row.querySelector('input').focus();
        markDirty();
      }
      var remove = event.target.closest('[data-remove-line]');
      if (remove) {
        var line = remove.closest('[data-line]');
        var finish = function () {
          if (lines.querySelectorAll('[data-line]').length > 1) line.remove();
          else line.querySelectorAll('input').forEach(function (input) { input.value = ''; });
          line.classList.remove('is-leaving');
          recalc();
          markDirty();
        };
        if (reduceMotion) finish(); else { line.classList.add('is-leaving'); setTimeout(finish, 180); }
      }
      var templateButton = event.target.closest('[data-template-lines]');
      if (templateButton) {
        var template = JSON.parse(templateButton.getAttribute('data-template') || '[]');
        var existing = lines.querySelectorAll('[data-line]');
        var hasContent = Array.prototype.some.call(existing, function (row) { return !isEmptyLine(row); });
        if (hasContent && !window.confirm('De huidige regels vervangen door de standaardofferte?')) return;
        existing.forEach(function (row) { row.remove(); });
        var firstEmpty = null;
        template.forEach(function (values) {
          var row = addLine(values);
          var qty = row.querySelector('[name="lineQty"]');
          if (!qty.value) { qty.classList.add('needs'); if (!firstEmpty) firstEmpty = qty; }
        });
        applyPackage(true);
        recalc();
        markDirty();
        if (firstEmpty) firstEmpty.focus();
      }
    });
    // Ook bij een klik op de maat die al gekozen is: dan komt er geen 'change', maar de verzendregel moet wel kloppen.
    document.addEventListener('click', function (event) {
      if (event.target.name === 'packageSize') { applyPackage(false); recalc(); markDirty(); }
    });
    // Nieuwe offerte: de standaardmaat staat al aangevinkt, dus zet de verzendregel er meteen bij.
    var pkgBox = document.querySelector('[data-packages]');
    if (pkgBox && pkgBox.hasAttribute('data-fresh') && !shippingRow()) applyPackage(false, true);
    recalc();
  }

  // ---------- Pakketmaat: verzendregel volgt de keuze ----------
  function shippingRow() {
    return Array.prototype.find.call(lines.querySelectorAll('[data-line]'), function (row) {
      return /verzend|shipping|porto/i.test(row.querySelector('[name="lineLabel"]').value);
    });
  }
  function applyPackage(fromTemplate, asNewRow) {
    var box = document.querySelector('[data-packages]');
    var picked = box && box.querySelector('[name="packageSize"]:checked');
    if (!picked || !lines || box.hasAttribute('data-paid')) return;
    var was = box.querySelector('[name="packageSizeWas"]');
    if (was) was.value = picked.value;
    var row = shippingRow();
    if (picked.value === 'pickup') {
      if (row) { if (lines.querySelectorAll('[data-line]').length > 1) row.remove(); else row.querySelectorAll('input').forEach(function (input) { input.value = ''; }); }
      return;
    }
    if (!row) {
      if (fromTemplate) return;
      var empty = asNewRow ? null : Array.prototype.find.call(lines.querySelectorAll('[data-line]'), isEmptyLine);
      row = empty || addLine();
    }
    row.querySelector('[name="lineLabel"]').value = picked.getAttribute('data-line-label');
    row.querySelector('[name="lineDescription"]').value = picked.getAttribute('data-line-desc');
    row.querySelector('[name="lineQty"]').value = '1';
    row.querySelector('[name="lineUnit"]').value = picked.getAttribute('data-line-unit');
    row.querySelector('[name="lineQty"]').classList.remove('needs');
  }

  // ---------- Niet-opgeslagen wijzigingen ----------
  var dirtyForm = document.querySelector('[data-dirty-form]');
  var savebar = document.querySelector('[data-savebar]');
  var saveText = document.querySelector('[data-save-text]');
  var dirty = false;
  var submitting = false;

  function markDirty() {
    if (dirty || !savebar) return;
    dirty = true;
    savebar.classList.add('is-dirty');
    if (saveText) saveText.textContent = 'Je hebt wijzigingen die nog niet zijn opgeslagen';
  }

  if (dirtyForm) {
    var formId = dirtyForm.id;
    var belongs = function (el) {
      if (!el || !el.name) return false;
      return el.form === dirtyForm || (formId && el.getAttribute('form') === formId);
    };
    document.addEventListener('input', function (event) { if (belongs(event.target)) markDirty(); });
    document.addEventListener('change', function (event) { if (belongs(event.target)) markDirty(); });
    dirtyForm.addEventListener('submit', function () { submitting = true; });
    window.addEventListener('beforeunload', function (event) {
      if (dirty && !submitting) { event.preventDefault(); event.returnValue = ''; }
    });
    // Een ander formulier (bijv. label maken) verstuurt bewust zonder de wijzigingen
    document.querySelectorAll('form').forEach(function (form) {
      if (form === dirtyForm) return;
      form.addEventListener('submit', function (event) {
        if (dirty && !form.closest('[data-savebar]') && !window.confirm('Je wijzigingen zijn nog niet opgeslagen. Toch doorgaan?')) { cancel(event, form); return; }
        submitting = true;
      });
    });
  }

  // Track & trace ingevuld terwijl de order klaarstaat: status gaat bij opslaan naar Verzonden
  var tracking = document.querySelector('[data-tracking]');
  var statusSelect = document.querySelector('[data-status-select]');
  if (tracking && statusSelect) {
    var hint = document.querySelector('[data-tracking-hint]');
    var original = statusSelect.value;
    tracking.addEventListener('input', function () {
      var ready = ['paid', 'print_queue', 'ready_to_ship'].indexOf(original) !== -1;
      if (tracking.value.trim() && ready) {
        statusSelect.value = 'shipped';
        if (hint) hint.hidden = false;
      } else {
        statusSelect.value = original;
        if (hint) hint.hidden = true;
      }
    });
  }

  // Bevestigen voor onomkeerbare acties
  document.querySelectorAll('form[data-confirm]').forEach(function (form) {
    form.addEventListener('submit', function (event) {
      if (!window.confirm(form.getAttribute('data-confirm'))) cancel(event, form);
    });
  });
  document.addEventListener('click', function (event) {
    var button = event.target.closest('[data-confirm-click]');
    if (button && !window.confirm(button.getAttribute('data-confirm-click'))) event.preventDefault();
  });

  // ---------- Dialogen vooraf invullen (filament) ----------
  document.addEventListener('click', function (event) {
    var opener = event.target.closest('[data-open][data-fill]');
    if (!opener) return;
    var dialog = document.getElementById(opener.getAttribute('data-open'));
    if (!dialog) return;
    var values = {};
    try { values = JSON.parse(opener.getAttribute('data-fill')); } catch (error) { values = {}; }
    Object.keys(values).forEach(function (name) {
      var field = dialog.querySelector('[name="' + name + '"]');
      if (!field || !values[name]) return;
      if (field.tagName === 'SELECT' && !Array.prototype.some.call(field.options, function (option) { return option.value === values[name]; })) {
        var extra = document.createElement('option');
        extra.value = values[name];
        extra.textContent = values[name];
        field.insertBefore(extra, field.querySelector('option[value="__new"]'));
      }
      field.value = values[name];
      var optionField = field.closest('[data-option-field]');
      if (optionField) syncOption(optionField);
      // Laat de rest van het formulier (zoals de totaalprijs) meebewegen met de vooraf ingevulde waarde.
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
    var grams = dialog.querySelector('[name="grams"]');
    if (grams) setTimeout(function () { grams.focus(); }, 30);
  });

  // ---------- Keuzelijsten met 'Nieuwe optie' (filament) ----------
  // Kies je '+ Nieuwe …', dan verschijnt een tekstveld. Lijkt de nieuwe naam op een bestaande optie
  // (hoofdletters, spaties, een tikfout), dan stellen we de bestaande voor tegen dubbele invoer.
  function norm(value) {
    return String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9+]/g, '');
  }
  function distance(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 3;
    var prev = [];
    for (var j = 0; j <= b.length; j += 1) prev[j] = j;
    for (var i = 1; i <= a.length; i += 1) {
      var cur = [i];
      for (var k = 1; k <= b.length; k += 1) cur[k] = Math.min(prev[k] + 1, cur[k - 1] + 1, prev[k - 1] + (a[i - 1] === b[k - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[b.length];
  }
  function lookalikes(value, options) {
    var n = norm(value);
    if (n.length < 2) return [];
    return options.filter(function (option) {
      var o = norm(option);
      if (!o) return false;
      if (o === n) return true;
      if (n.length >= 3 && o.length >= 3 && (o.indexOf(n) === 0 || n.indexOf(o) === 0)) return true;
      return distance(n, o) <= (Math.min(n.length, o.length) >= 5 ? 2 : 1);
    });
  }
  function optionParts(field) {
    return { select: field.querySelector('[data-option-select]'), input: field.querySelector('[data-option-new]'), hint: field.querySelector('[data-option-hint]') };
  }
  function syncOption(field) {
    var parts = optionParts(field);
    if (!parts.input) return parts; // keuzelijst zonder 'Nieuwe optie' (bijv. materiaal voor producenten)
    var isNew = parts.select.value === '__new';
    parts.input.hidden = !isNew;
    parts.input.required = isNew;
    if (!isNew) { parts.hint.hidden = true; parts.hint.innerHTML = ''; }
    return parts;
  }
  function checkOption(field) {
    var parts = optionParts(field);
    var options = [];
    try { options = JSON.parse(parts.input.getAttribute('data-options') || '[]'); } catch (error) { options = []; }
    var matches = parts.select.value === '__new' ? lookalikes(parts.input.value, options).slice(0, 3) : [];
    parts.hint.hidden = !matches.length;
    parts.hint.innerHTML = '';
    if (!matches.length) return matches;
    parts.hint.appendChild(document.createTextNode('Bestaat al: '));
    matches.forEach(function (match, index) {
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = match;
      button.addEventListener('click', function () {
        parts.select.value = match;
        parts.input.value = '';
        syncOption(field);
      });
      if (index) parts.hint.appendChild(document.createTextNode(', '));
      parts.hint.appendChild(button);
    });
    parts.hint.appendChild(document.createTextNode('. Kies die, of sla op om toch iets nieuws toe te voegen.'));
    return matches;
  }
  document.querySelectorAll('[data-option-field]').forEach(function (field) {
    var parts = optionParts(field);
    if (!parts.select || !parts.input) return;
    parts.select.addEventListener('change', function () {
      syncOption(field);
      if (parts.select.value === '__new') setTimeout(function () { parts.input.focus(); }, 20);
    });
    parts.input.addEventListener('input', function () { delete parts.input.dataset.confirmed; checkOption(field); });
  });
  // Opslaan met een naam die op een bestaande lijkt: de eerste keer tegenhouden, de tweede keer mag het.
  document.querySelectorAll('form[data-option-form]').forEach(function (form) {
    form.addEventListener('submit', function (event) {
      var blocked = null;
      form.querySelectorAll('[data-option-field]').forEach(function (field) {
        var parts = optionParts(field);
        if (blocked || !parts.input || parts.input.hidden || parts.input.dataset.confirmed === parts.input.value) return;
        if (checkOption(field).length) { parts.input.dataset.confirmed = parts.input.value; blocked = parts.input; }
      });
      if (blocked) { cancel(event, form); blocked.focus(); }
    });
  });

  // ---------- Filament via Pr3nt: totaalprijs live ----------
  document.querySelectorAll('[data-shop]').forEach(function (grid) {
    var shop = {};
    try { shop = JSON.parse(grid.getAttribute('data-shop')); } catch (error) { return; }
    var form = grid.closest('form');
    var total = grid.querySelector('[data-shop-total]');
    var colorSelect = form.querySelector('[data-shop-color]');
    // Alleen de kleuren die Bambu Lab in dit materiaal verkoopt (als we die kennen).
    function filterColors() {
      if (!colorSelect) return;
      var type = form.querySelector('[name="type"]').value;
      var known = Array.prototype.some.call(colorSelect.options, function (option) { return (option.getAttribute('data-for') || '').split('|').indexOf(type) > -1; });
      Array.prototype.forEach.call(colorSelect.options, function (option) {
        var fits = !known || (option.getAttribute('data-for') || '').split('|').indexOf(type) > -1;
        option.hidden = !fits;
        option.disabled = !fits;
      });
      if (colorSelect.selectedOptions[0] && colorSelect.selectedOptions[0].disabled) {
        var first = Array.prototype.filter.call(colorSelect.options, function (option) { return !option.disabled; })[0];
        if (first) colorSelect.value = first.value;
      }
    }
    function update() {
      filterColors();
      var type = form.querySelector('[name="type"]').value;
      var color = colorSelect ? colorSelect.value : '';
      var kg = Math.max(1, Math.min(20, Math.round(Number(form.querySelector('[name="kilos"]').value) || 1)));
      var prices = shop[type] || {};
      var list = prices[color] || prices[''];
      var amount = list && list[kg - 1] ? Number(list[kg - 1]) : 0;
      total.value = amount ? euro(amount) : '';
      var split = form.querySelector('.pay-split');
      var note = split && split.querySelector('[data-pay-split]');
      if (note) {
        var saldo = Math.max(0, Number(split.getAttribute('data-available')) || 0);
        if (!amount || amount <= saldo) {
          note.textContent = 'Gaat van je volgende uitbetaling af.';
          split.classList.remove('is-short');
        } else {
          var fromSaldo = Math.round(saldo * 100) / 100;
          var rest = Math.round((amount - fromSaldo) * 100) / 100;
          note.textContent = (fromSaldo > 0 ? euro(fromSaldo) + ' van je saldo, ' : 'Te weinig saldo. ') + euro(rest) + ' betaal je daarna via iDEAL (Mollie).';
          split.classList.add('is-short');
        }
      }
    }
    form.addEventListener('input', update);
    form.addEventListener('change', update);
    update();
  });

  // ---------- Instellingen: aantal printers ----------
  var countInput = document.querySelector('[data-printer-count]');
  var names = document.querySelector('[data-printer-names]');
  if (countInput && names) {
    countInput.addEventListener('input', function () {
      var count = Math.max(1, Math.min(20, Number(countInput.value) || 1));
      var fields = names.querySelectorAll('.printer-name');
      for (var i = fields.length; i < count; i += 1) {
        var label = document.createElement('label');
        label.className = 'field printer-name';
        label.innerHTML = '<span>Printer ' + (i + 1) + '</span><input name="printerName">';
        label.querySelector('input').value = 'Printer ' + (i + 1);
        names.appendChild(label);
      }
      for (var j = fields.length - 1; j >= count; j -= 1) fields[j].remove();
    });
  }

  // ---------- Website: lange groepen (stappen, FAQ) inklappen ----------
  document.querySelectorAll('.cms .field-grid > .group').forEach(function (group) {
    var legend = group.querySelector(':scope > legend');
    if (!legend) return;
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'fold';
    button.textContent = legend.textContent;
    button.setAttribute('aria-expanded', 'false');
    legend.textContent = '';
    legend.appendChild(button);
    group.classList.add('is-folded');
    button.addEventListener('click', function () {
      var open = group.classList.toggle('is-folded') === false;
      button.setAttribute('aria-expanded', String(open));
    });
  });

  // ---------- Planning ----------
  var day = document.querySelector('[data-scroll-hour]');
  if (day) {
    var hourHeight = Number(day.getAttribute('data-hour-height')) || 36;
    day.scrollTop = Number(day.getAttribute('data-scroll-hour')) * hourHeight;
    var nowLine = day.querySelector('[data-now-line]');
    if (nowLine) {
      setInterval(function () {
        var parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
        var hh = Number(parts.filter(function (p) { return p.type === 'hour'; })[0].value);
        var mm = Number(parts.filter(function (p) { return p.type === 'minute'; })[0].value);
        nowLine.style.top = ((hh * 60 + mm) / 60) * hourHeight + 'px';
        var label = nowLine.querySelector('span');
        if (label) label.textContent = String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
      }, 60000);
    }
  }
  document.querySelectorAll('[data-autosubmit]').forEach(function (input) {
    input.addEventListener('change', function () { if (input.value) input.form.submit(); });
  });

  // Productiebord: kaart die net verplaatst is in beeld brengen
  function showMoved() {
    var landed = document.querySelector('.job.is-moved, .job-row.is-moved');
    if (landed) landed.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'nearest', inline: 'center' });
    return landed;
  }
  var moved = showMoved();

  // ---------- Productiebord: kaarten slepen ----------
  // Een kaart oppakken laat hem aan je cursor hangen en meeslingeren. Loslaten in een andere kolom
  // verstuurt hetzelfde formulier als de knoppen op de kaart, en ververst daarna alleen het bord.
  if (document.querySelector('[data-board]')) {
    document.body.classList.add('can-drag');
    var drag = null;
    var interactive = 'a, button, input, select, textarea, summary, label, details[open], .job-files';

    function fieldsFor(card, lane) {
      var d = card.dataset;
      var planned = Boolean(d.start);
      var fields = { assignedPrinter: d.printer, scheduledStartAt: d.start, estimatedPrintHours: d.hours };
      if (lane === 'plan') { fields.status = 'paid'; fields.scheduledStartAt = ''; }
      if (lane === 'planned') {
        fields.status = 'paid';
        if (!planned) { fields.assignedPrinter = d.slotPrinter; fields.scheduledStartAt = d.slotStart; }
      }
      if (lane === 'printing') {
        fields.status = 'print_queue';
        if (!planned) { fields.assignedPrinter = d.nowPrinter; fields.scheduledStartAt = d.nowStart; }
      }
      if (lane === 'ship') fields.status = 'ready_to_ship';
      return fields;
    }

    function laneAt(x, y) {
      var el = document.elementFromPoint(x, y);
      return el && el.closest ? el.closest('.lane[data-lane]') : null;
    }

    function setOver(lane) {
      if (drag.over === lane) return;
      if (drag.over) drag.over.classList.remove('is-over');
      if (drag.slot) drag.slot.remove();
      drag.over = lane;
      drag.slot = null;
      if (lane && lane.dataset.lane !== drag.from) {
        lane.classList.add('is-over');
        drag.slot = document.createElement('div');
        drag.slot.className = 'drop-slot';
        drag.slot.style.height = drag.rect.height + 'px';
        drag.slot.innerHTML = '<span>Hier loslaten</span>';
        var body = lane.querySelector('.lane-body');
        var empty = body.querySelector('.lane-empty');
        body.insertBefore(drag.slot, empty || body.firstChild);
      }
    }

    function start() {
      var card = drag.card;
      var rect = card.getBoundingClientRect();
      drag.rect = rect;
      drag.ox = drag.x - rect.left;
      drag.oy = drag.y - rect.top;
      var ghost = card.cloneNode(true);
      ghost.removeAttribute('id');
      ghost.classList.remove('is-moved');
      ghost.classList.add('job-ghost');
      ghost.setAttribute('aria-hidden', 'true');
      ghost.style.width = rect.width + 'px';
      ghost.style.transformOrigin = drag.ox + 'px ' + drag.oy + 'px';
      document.body.appendChild(ghost);
      drag.ghost = ghost;
      drag.started = true;
      drag.angle = 0;
      drag.spin = reduceMotion ? 0 : (drag.x > rect.left + rect.width / 2 ? -2.4 : 2.4);
      drag.lastX = drag.x;
      drag.lift = 0;
      drag.t0 = performance.now();
      card.classList.add('is-lifted');
      document.body.classList.add('is-dragging');
      if (navigator.vibrate && drag.touch) navigator.vibrate(12);
      tick();
    }

    // Slinger: de kaart hangt aan het punt waar je hem vastpakt en zwaait na met de beweging.
    function tick() {
      if (!drag || !drag.started || drag.dropping) return;
      var dx = drag.x - drag.lastX;
      drag.lastX = drag.x;
      if (!reduceMotion) {
        var sway = Math.sin((performance.now() - drag.t0) / 420) * 0.6;
        drag.spin += dx * 0.32 - (drag.angle - sway) * 0.09;
        drag.spin *= 0.86;
        drag.angle = Math.max(-26, Math.min(26, drag.angle + drag.spin));
      }
      drag.lift = Math.min(1, drag.lift + 0.18);
      var scale = 1 + 0.04 * drag.lift;
      drag.ghost.style.transform = 'translate(' + (drag.x - drag.ox) + 'px,' + (drag.y - drag.oy) + 'px) rotate(' + drag.angle.toFixed(2) + 'deg) scale(' + scale + ')';
      autoScroll();
      drag.frame = requestAnimationFrame(tick);
    }

    function autoScroll() {
      var edge = 60;
      var board = document.querySelector('[data-board]');
      if (drag.y < edge) window.scrollBy(0, -Math.ceil((edge - drag.y) / 4));
      else if (drag.y > window.innerHeight - edge) window.scrollBy(0, Math.ceil((drag.y - window.innerHeight + edge) / 4));
      if (board && board.scrollWidth > board.clientWidth) {
        var box = board.getBoundingClientRect();
        if (drag.x < box.left + edge) board.scrollLeft -= Math.ceil((box.left + edge - drag.x) / 4);
        else if (drag.x > box.right - edge) board.scrollLeft += Math.ceil((drag.x - box.right + edge) / 4);
      }
      setOver(laneAt(drag.x, drag.y));
    }

    function settle(ghost, rect, done) {
      ghost.classList.add('is-settling');
      ghost.style.transform = 'translate(' + rect.left + 'px,' + rect.top + 'px) rotate(0deg) scale(1)';
      var finished = false;
      function end() { if (finished) return; finished = true; done(); }
      ghost.addEventListener('transitionend', end);
      setTimeout(end, reduceMotion ? 0 : 320);
    }

    function cleanup() {
      if (!drag) return;
      clearTimeout(drag.timer);
      cancelAnimationFrame(drag.frame);
      if (drag.over) drag.over.classList.remove('is-over');
      if (drag.slot) drag.slot.remove();
      if (drag.ghost) drag.ghost.remove();
      drag.card.classList.remove('is-lifted');
      document.body.classList.remove('is-dragging');
      drag = null;
    }

    function swapBoard(html) {
      var next = new DOMParser().parseFromString(html, 'text/html');
      var live = next.querySelector('[data-work-live]');
      if (!live || !next.querySelector('[data-board]')) return false;
      document.querySelector('[data-work-live]').replaceWith(live);
      ['.side-nav', '.side-printers', '.bottom-nav'].forEach(function (selector) {
        var fresh = next.querySelector(selector);
        var old = document.querySelector(selector);
        if (fresh && old) old.replaceWith(fresh);
      });
      showMoved();
      return true;
    }

    function drop() {
      var lane = drag.over;
      var target = lane && lane.dataset.lane;
      cancelAnimationFrame(drag.frame);
      drag.dropping = true;
      if (!target || target === drag.from) {
        var home = drag.card.getBoundingClientRect();
        settle(drag.ghost, home, cleanup);
        return;
      }
      var current = drag;
      settle(current.ghost, current.slot.getBoundingClientRect(), function () {
        current.ghost.classList.add('is-saving');
      });
      var body = new URLSearchParams(fieldsFor(current.card, target));
      fetch(current.card.dataset.action, { method: 'POST', body: body, credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
        .then(function (response) {
          if (!response.ok) throw new Error('Opslaan mislukt');
          return response.text();
        })
        .then(function (html) {
          if (!swapBoard(html)) throw new Error('Onverwacht antwoord');
          if (current.ghost) current.ghost.remove();
          document.body.classList.remove('is-dragging');
          drag = null;
        })
        .catch(function () { window.location.reload(); });
    }

    document.addEventListener('pointerdown', function (event) {
      if (drag || event.button > 0) return;
      var card = event.target.closest && event.target.closest('[data-board] .job[data-drag]');
      if (!card || event.target.closest(interactive)) return;
      drag = { card: card, from: card.dataset.lane, x: event.clientX, y: event.clientY, sx: event.clientX, sy: event.clientY, id: event.pointerId, touch: event.pointerType !== 'mouse' };
      // Op een telefoon even vasthouden om op te pakken, zodat scrollen gewoon blijft werken
      if (drag.touch) drag.timer = setTimeout(function () { if (drag && !drag.started) start(); }, 260);
    });

    document.addEventListener('pointermove', function (event) {
      if (!drag || event.pointerId !== drag.id) return;
      drag.x = event.clientX;
      drag.y = event.clientY;
      if (drag.started || drag.dropping) return;
      var moved = Math.abs(drag.x - drag.sx) + Math.abs(drag.y - drag.sy);
      if (drag.touch) { if (moved > 10) cleanup(); }
      else if (moved > 6) start();
    });

    document.addEventListener('touchmove', function (event) {
      if (drag && drag.started) event.preventDefault();
    }, { passive: false });

    document.addEventListener('pointerup', function (event) {
      if (!drag || event.pointerId !== drag.id || drag.dropping) return;
      if (drag.started) drop();
      else cleanup();
    });

    document.addEventListener('pointercancel', function (event) {
      if (drag && event.pointerId === drag.id && !drag.dropping) cleanup();
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && drag && drag.started && !drag.dropping) {
        setOver(null);
        drop();
      }
    });

    // Een sleepbeweging is geen klik
    document.addEventListener('click', function (event) {
      if (document.body.classList.contains('is-dragging')) { event.preventDefault(); event.stopPropagation(); }
    }, true);
    document.addEventListener('contextmenu', function (event) {
      if (drag && drag.touch) event.preventDefault();
    });
  }
  if (window.location.hash && /^#q-/.test(window.location.hash)) {
    var card = document.getElementById(decodeURIComponent(window.location.hash.slice(1)));
    if (card) {
      var plan = card.querySelector('details.card-more');
      if (plan && !moved) plan.open = true;
      card.classList.add('is-moved');
    }
  }

  // Productie en overzicht verversen zichzelf, zodat een order die iemand anders net accepteerde vanzelf verdwijnt.
  var live = document.querySelector('[data-work-live][data-refresh]');
  if (live && window.fetch && window.DOMParser) {
    var every = Math.max(20, Number(live.getAttribute('data-refresh')) || 45) * 1000;
    setInterval(function () {
      var current = document.querySelector('[data-work-live][data-refresh]');
      if (!current || document.hidden || document.body.classList.contains('is-dragging')) return;
      var active = document.activeElement;
      if (active && current.contains(active) && /INPUT|TEXTAREA|SELECT/.test(active.tagName)) return;
      fetch(location.pathname + location.search, { credentials: 'same-origin', headers: { 'X-Requested-With': 'refresh' } })
        .then(function (response) { return response.ok && !response.redirected ? response.text() : null; })
        .then(function (html) {
          if (!html) return;
          var next = new DOMParser().parseFromString(html, 'text/html');
          var fresh = next.querySelector('[data-work-live][data-refresh]');
          if (!fresh || fresh.innerHTML === current.innerHTML) return;
          current.replaceWith(fresh);
          ['.side-nav', '.bottom-nav'].forEach(function (selector) {
            var nav = next.querySelector(selector);
            var oldNav = document.querySelector(selector);
            if (nav && oldNav) oldNav.replaceWith(nav);
          });
        })
        .catch(function () {});
    }, every);
  }
})();
