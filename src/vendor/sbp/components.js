const escapeHTML=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// Shared markup for the dashboard and client inventory. IDs remain optional so
// live counters can update in place without replacing focused controls.
export function metricCells(items){
 return items.map(({label,value='—',id,action,indicator,indicatorTone=''})=>{
  const tag=action?'button':'div';
  return `<${tag} class="ui-metric"${action?` type="button" id="${escapeHTML(action)}"`:''}><span class="ui-metric-label">${indicator?`<i id="${escapeHTML(indicator)}" class="ui-metric-indicator ${escapeHTML(indicatorTone)}" aria-hidden="true"></i>`:''}${escapeHTML(label)}</span><strong class="ui-metric-value"${id?` id="${escapeHTML(id)}"`:''}>${escapeHTML(value)}</strong></${tag}>`;
 }).join('');
}

// tools is application-authored markup (never unescaped user text).
export function widgetHeader(title,tools=''){
 return `<div class="ui-widget-header"><h2>${escapeHTML(title)}</h2>${tools}</div>`;
}

export function searchField({id,inventory=false,label,placeholder,value=''}){
 return `<label class="search-field"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg><input type="search"${id?` id="${escapeHTML(id)}"`:''}${inventory?' data-inventory-search':''} aria-label="${escapeHTML(label)}" placeholder="${escapeHTML(placeholder)}" value="${escapeHTML(value)}"></label>`;
}

export function clearFilters({inventory=false,action,disabled=true,label='Clear server filters'}={}){
 return `<button type="button" class="quiet inventory-clear"${inventory?' data-inventory-clear':''}${action?` data-act="${escapeHTML(action)}"`:''} aria-label="${escapeHTML(label)}" title="Clear filters"${disabled?' disabled':''}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg></button>`;
}

// Read-only identity is presented as text, never as a disabled form control.
export function serverIdentity(node,addresses=[],addressesOnly=false){
 let host='';try{host=new URL(node.url).hostname.replace(/^\[|\]$/g,'');}catch{}
 const ips=[...new Set([host,...addresses].filter(Boolean))];
 const extra=ips.slice(1);
 const addressList=ips.length?`<div class="ui-address-list"><span class="ui-address">${escapeHTML(ips[0])}</span>${extra.length?`<span class="ui-address-more"><button type="button" class="secondary ui-address-toggle" aria-haspopup="dialog" aria-label="${extra.length} more addresses" title="${escapeHTML(extra.join(' · '))}">+${extra.length}</button><div class="ui-address-extra" data-address-menu popover="auto" role="dialog" aria-label="Additional addresses">${extra.map(ip=>`<span class="ui-address">${escapeHTML(ip)}</span>`).join('')}</div></span>`:''}</div>`:'—';
 if(addressesOnly)return addressList;
 return `<dl class="ui-server-identity"><div><dt>Server</dt><dd>${escapeHTML(node.name)}</dd></div><div><dt>IP / hostname</dt><dd>${addressList}</dd></div></dl>`;
}

export const pageArrow=direction=>`<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${direction==='prev'?'m10 4-4 4 4 4':'m6 4 4 4-4 4'}"/></svg>`;

export const disclosureArrow=()=>pageArrow('next').replace('<svg ','<svg class="ui-disclosure-icon" ');

// content is application-authored markup; the disclosure label is always escaped.
export function helpDisclosure(title,content){
 return `<details class="ui-help"><summary class="ui-disclosure">${disclosureArrow()}<span>${escapeHTML(title)}</span></summary><div class="ui-help-content ui-detail">${content}</div></details>`;
}
