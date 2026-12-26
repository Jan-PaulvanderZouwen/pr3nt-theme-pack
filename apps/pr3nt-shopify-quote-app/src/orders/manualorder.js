// Eigen order invoeren vanuit het portaal (telefoon, beurs, vrienden, eigen print).
// Niets is verplicht behalve dat je iets invult waaraan je de order herkent: een naam, een mailadres, een omschrijving of een bestand.
// Het opslaan zelf staat in server.js, omdat daar de upload en de ontvangstmail al zitten.
import { e } from '../ui/layout.js';
import { renderAdmin, pageHead, notice } from '../ui/adminshell.js';

const materials = ['PLA', 'PETG', 'TPU', 'ABS', 'ASA', 'Anders'];

export const manualStartStatuses = [
  ['received', 'Aanvraag: ik maak nog een offerte'],
  ['paid', 'Al betaald of eigen order: direct naar productie'],
];

function field(label, input, { hint = '', wide = false } = {}) {
  return `<label class="field${wide ? ' span-2' : ''}"><span>${label}${hint ? ` <small>${hint}</small>` : ''}</span>${input}</label>`;
}

function text(name, values, attrs = '') {
  return `<input name="${name}" value="${e(values[name] || '')}" ${attrs}>`;
}

export function manualOrderPage({ user, context, error = '', values = {} }) {
  const v = values;
  const status = manualStartStatuses.some(([key]) => key === v.status) ? v.status : 'received';
  const materialOptions = ['', ...materials].map((m) => `<option value="${e(m)}"${(v.material || '') === m ? ' selected' : ''}>${m || 'Nog niet bekend'}</option>`).join('');
  const statusOptions = `<div class="choice" role="radiogroup" aria-label="Startstatus">${manualStartStatuses.map(([key, label]) => `<label><input type="radio" name="status" value="${key}"${key === status ? ' checked' : ''}><span>${e(label)}</span></label>`).join('')}</div>`;
  const head = pageHead({
    eyebrow: '<a class="back" href="/admin">← Orders</a>',
    title: 'Nieuwe order invoeren',
    text: 'Alles is optioneel. Vul in wat je weet; de rest kun je later in de order aanvullen, net als de offerteregels.',
  });
  const body = `${notice(error, 'warn')}${head}
<form method="post" action="/admin/orders/nieuw" enctype="multipart/form-data" class="settings" id="manual-order">
<section class="panel"><div class="panel-head"><h2>Klant</h2></div><div class="panel-body"><div class="form-grid">
${field('Naam', text('name', v, 'autocomplete="off" autofocus'))}
${field('E-mail', text('email', v, 'type="email" autocomplete="off"'), { hint: '(voor portaal en offertemail)' })}
${field('Telefoon', text('phone', v, 'type="tel" autocomplete="off"'))}
${field('Bedrijf', text('company', v, 'autocomplete="off"'))}
</div></div></section>
<section class="panel"><div class="panel-head"><h2>Print</h2></div><div class="panel-body"><div class="form-grid">
${field('Materiaal', `<select name="material">${materialOptions}</select>`)}
${field('Kleur', text('color', v, 'placeholder="Bijv. zwart, of leeg laten"'))}
${field('Omschrijving', `<textarea name="description" rows="3" placeholder="Wat moet er geprint worden?">${e(v.description || '')}</textarea>`, { wide: true })}
${field('Bestanden', '<input type="file" name="files" multiple accept=".stl,.3mf,.obj,.step,.stp,.jpg,.jpeg,.png,.webp,.pdf,.heic">', { hint: '(STL, 3MF, OBJ, STEP, foto of PDF)', wide: true })}
<label class="field"><span>Spoed</span><select name="rush"><option value="Nee">Nee</option><option value="Ja"${v.rush === 'Ja' ? ' selected' : ''}>Ja</option></select></label>
</div></div></section>
<details class="panel reveal-panel"${[v.street, v.postalCode, v.city].some(Boolean) ? ' open' : ''}><summary class="panel-head"><h2>Verzendadres <small class="muted">(optioneel)</small></h2></summary><div class="panel-body"><div class="form-grid">
${field('Straat en huisnummer', text('address', v, 'autocomplete="off"'), { wide: true })}
${field('Postcode', text('postalCode', v, 'autocomplete="off"'))}
${field('Plaats', text('city', v, 'autocomplete="off"'))}
${field('Land', `<input name="country" value="${e(v.country || 'Nederland')}">`)}
</div></div></details>
<section class="panel"><div class="panel-head"><h2>Start</h2></div><div class="panel-body" style="display:grid;gap:10px">
${statusOptions}
${field('Interne notitie', `<textarea name="internalNote" rows="2" placeholder="Alleen voor jezelf">${e(v.internalNote || '')}</textarea>`)}
<label class="opt"><input type="checkbox" name="mailCustomer" value="1"${v.mailCustomer === '1' ? ' checked' : ''}> Klant een mail sturen met de link naar het klantportaal <small class="muted">(alleen als er een e-mailadres is)</small></label>
</div></section>
<div class="savebar"><span class="savebar-text">Na opslaan open je de order en vul je de offerte aan</span><a class="btn btn-quiet" href="/admin">Annuleren</a><button class="btn btn-primary" type="submit">Order aanmaken</button></div>
</form>
<style>#manual-order{display:grid;gap:16px}#manual-order .opt{display:flex;gap:8px;align-items:center;font-size:15px;cursor:pointer}#manual-order .opt input{width:18px;height:18px;accent-color:var(--green)}#manual-order details>summary{cursor:pointer;list-style:none}#manual-order details>summary::-webkit-details-marker{display:none}#manual-order details>summary h2::after{content:" +";color:var(--muted)}#manual-order details[open]>summary h2::after{content:""}</style>`;
  return renderAdmin({ title: 'Nieuwe order', user, active: 'orders', context, body });
}
