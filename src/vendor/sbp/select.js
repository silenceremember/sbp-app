import {searchField} from './components.js';
import {bindPopover,consumePopoverToggle} from './popover.js';
// Progressive enhancement: the original select remains the form/event source.
const arrow='<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>';
let nextID=0;
const roots=new WeakMap();
function optionDetail(option){try{return option?.dataset.serverUrl?new URL(option.dataset.serverUrl).hostname.replace(/^\[|\]$/g,''):'';}catch{return '';}}
function setOptionLabel(element,label,detail){element.replaceChildren();const name=element.ownerDocument.createElement('span');name.className='ui-select-value';name.textContent=label;element.append(name);if(detail){const info=element.ownerDocument.createElement('span');info.className='ui-select-detail';info.textContent=detail;element.append(info);}element.title=[label,detail].filter(Boolean).join(' · ');}
export function setupSelects(root){
 if(roots.has(root))return ()=>{};
 const entries=new Map();let frame=0,disposed=false;
 const doc=root.ownerDocument||root;
 function enhance(select){
  const lifetime=new AbortController(),labels=[...select.labels||[]].map(label=>({label,forValue:label.getAttribute('for')})),original={tabindex:select.getAttribute('tabindex'),hidden:select.getAttribute('aria-hidden')};
  const labelText=labels[0]?.label.childNodes[0]?.textContent?.trim();
  const wrap=doc.createElement('span');wrap.className='ui-select';wrap.dataset.selectId=select.id||'';
  select.before(wrap);wrap.append(select);select.classList.add('ui-native-select');select.tabIndex=-1;select.setAttribute('aria-hidden','true');
  const trigger=doc.createElement('button');trigger.type='button';trigger.className='ui-select-trigger secondary';trigger.id='select-trigger-'+(++nextID);for(const {label} of labels)label.htmlFor=trigger.id;trigger.setAttribute('role','combobox');trigger.setAttribute('aria-haspopup','listbox');trigger.setAttribute('aria-expanded','false');trigger.innerHTML='<span class="ui-select-label"></span>'+arrow;wrap.append(trigger);
  const popup=doc.createElement('div');popup.className='ui-select-popup';popup.setAttribute('popover','auto');wrap.append(popup);
  popup.insertAdjacentHTML('beforeend',searchField({label:'Search options',placeholder:'Search'}));const searchWrap=popup.firstElementChild,search=searchWrap.querySelector('input');search.classList.add('ui-select-search');
  const list=doc.createElement('div');list.id='select-options-'+(++nextID);list.className='ui-select-options';list.setAttribute('role','listbox');search.setAttribute('role','combobox');search.setAttribute('aria-autocomplete','list');search.setAttribute('aria-controls',list.id);search.setAttribute('aria-expanded','false');popup.append(list);trigger.setAttribute('aria-controls',list.id);
  let signature='',active=-1;
  // Keep search and options aligned; reserve a gutter only for actual overflow.
  let scrollFrame=0;
  function alignScroll(){
   scrollFrame=0;if(!popup.matches(':popover-open'))return;
   const overflowing=list.scrollHeight>list.clientHeight+1;
   popup.classList.toggle('has-scroll',overflowing);
   popup.style.setProperty('--select-scrollbar',overflowing?Math.max(0,list.offsetWidth-list.clientWidth)+'px':'0px');
  }
  function scheduleScroll(){if(!scrollFrame)scrollFrame=requestAnimationFrame(alignScroll);}
  const scrollObserver=new ResizeObserver(scheduleScroll);scrollObserver.observe(list);
  const overlay=bindPopover(popup,trigger,{minWidth:180,maxHeight:300,onClose:()=>{trigger.removeAttribute('aria-activedescendant');search.removeAttribute('aria-activedescendant');search.setAttribute('aria-expanded','false');}});
  const options=()=>[...list.querySelectorAll('[role=option]')].filter(x=>!x.hidden&&!x.disabled);
  function activate(index){const all=options();active=Math.max(0,Math.min(index,all.length-1));for(const el of list.children)el.classList.remove('is-current');const el=all[active];if(el){el.classList.add('is-current');trigger.setAttribute('aria-activedescendant',el.id);search.setAttribute('aria-activedescendant',el.id);const item=el.getBoundingClientRect(),viewport=list.getBoundingClientRect();if(item.top<viewport.top)list.scrollTop+=item.top-viewport.top;else if(item.bottom>viewport.bottom)list.scrollTop+=item.bottom-viewport.bottom;}}
  const position=()=>overlay.position();
  const close=focus=>overlay.close(focus);
  function sync(){
   if(!select.isConnected)return;
   const label=select.getAttribute('aria-label')||labelText||select.id||'Choose option';
   if(trigger.getAttribute('aria-label')!==label)trigger.setAttribute('aria-label',label);
   const disabled=select.matches(':disabled');if(trigger.disabled!==disabled)trigger.disabled=disabled;if(wrap.hidden!==select.hidden)wrap.hidden=select.hidden;
   const selected=select.selectedOptions[0],value=selected?.textContent||'Select',detail=optionDetail(selected),text=trigger.firstElementChild;if(text.dataset.label!==value||text.dataset.detail!==detail){setOptionLabel(text,value,detail);text.dataset.label=value;text.dataset.detail=detail;}
   trigger.title=[value,detail].filter(Boolean).join(' · ');if(select.validity.valid)trigger.removeAttribute('aria-invalid');trigger.setAttribute('aria-required',String(select.required));
   const key=JSON.stringify([...select.options].map(o=>[o.text,o.value,optionDetail(o),o.disabled||!!o.parentElement.disabled,o.hidden||o.parentElement.hidden,o.parentElement.tagName==='OPTGROUP'?o.parentElement.label:'']));
   if(key!==signature){signature=key;list.replaceChildren();let group='';[...select.options].forEach((o,index)=>{
    if(o.hidden||o.parentElement.hidden)return;const heading=o.parentElement.tagName==='OPTGROUP'?o.parentElement.label:'';
    if(heading&&heading!==group){const h=doc.createElement('div');h.className='ui-select-group';h.textContent=heading;list.append(h);}group=heading;
    const b=doc.createElement('button');b.type='button';b.className='secondary ui-select-option';b.role='option';b.id=list.id+'-'+index;b.dataset.index=index;setOptionLabel(b,o.text,optionDetail(o));b.setAttribute('aria-label',o.text+(optionDetail(o)?' ['+optionDetail(o)+']':''));b.disabled=o.disabled||o.parentElement.disabled;b.tabIndex=-1;
    b.onclick=()=>{select.selectedIndex=index;select.dispatchEvent(new Event('input',{bubbles:true,composed:true}));select.dispatchEvent(new Event('change',{bubbles:true,composed:true}));close(true);sync();};list.append(b);
   });searchWrap.hidden=select.options.length<=8;}
   for(const b of list.querySelectorAll('[role=option]')){const selected=Number(b.dataset.index)===select.selectedIndex;if(b.getAttribute('aria-selected')!==String(selected))b.setAttribute('aria-selected',selected);b.classList.toggle('primary',selected);b.classList.toggle('secondary',!selected);}
   if(disabled||select.hidden)close();else scheduleScroll();
  }
  trigger.onclick=()=>{const wasOpen=consumePopoverToggle(trigger);sync();if(wasOpen||overlay.isOpen)return close();search.value='';for(const b of list.children)b.hidden=false;overlay.open();search.setAttribute('aria-expanded','true');const all=options();activate(Math.max(0,all.findIndex(b=>Number(b.dataset.index)===select.selectedIndex)));if(!searchWrap.hidden)search.focus({preventScroll:true});};
  search.oninput=()=>{const q=search.value.trim().toLowerCase();for(const b of list.children)b.hidden=b.role==='option'?!b.textContent.toLowerCase().includes(q):!!q;activate(0);position();scheduleScroll();};
  const keyboard=e=>{if(e.key==='Tab'){setTimeout(()=>close(),0);return;}if(e.key==='Escape'&&popup.matches(':popover-open')){e.preventDefault();e.stopPropagation();close(true);return;}if(['ArrowDown','ArrowUp','Home','End','Enter',' '].includes(e.key)){if(e.target===search&&e.key===' ')return;e.preventDefault();e.stopPropagation();if(!popup.matches(':popover-open')){trigger.click();return;}if(e.key==='Enter'||e.key===' ')options()[active]?.click();else activate(e.key==='Home'?0:e.key==='End'?options().length-1:active+(e.key==='ArrowUp'?-1:1));}};
  trigger.addEventListener('keydown',keyboard);popup.addEventListener('keydown',keyboard);
  select.addEventListener('change',sync,{signal:lifetime.signal});select.addEventListener('invalid',e=>{e.preventDefault();trigger.setAttribute('aria-invalid','true');trigger.title=select.validationMessage;trigger.focus();},{signal:lifetime.signal});
  entries.set(select,{sync,close,popup,trigger,wrap,destroy:()=>{scrollObserver.disconnect();cancelAnimationFrame(scrollFrame);overlay.destroy();lifetime.abort();for(const {label,forValue} of labels)if(label.htmlFor===trigger.id){if(forValue===null)label.removeAttribute('for');else label.setAttribute('for',forValue);}for(const [name,value] of [['tabindex',original.tabindex],['aria-hidden',original.hidden]]){if(value===null)select.removeAttribute(name);else select.setAttribute(name,value);}select.classList.remove('ui-native-select');if(wrap.parentNode&&select.parentNode===wrap)wrap.before(select);wrap.remove();}});sync();
 }
 function update(){frame=0;if(disposed)return;for(const [select,entry]of entries){if(!select.isConnected||!root.contains(select)||select.parentNode!==entry.wrap||select.multiple){entry.destroy();entries.delete(select);}}for(const select of root.querySelectorAll('select:not([multiple])'))if(!entries.has(select))enhance(select);for(const entry of entries.values())entry.sync();}
 const observer=new MutationObserver(()=>{if(!frame)frame=requestAnimationFrame(update);});observer.observe(root,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled','selected','label','hidden','required','multiple','value','aria-label','data-server-url']});
 root.addEventListener('reset',scheduleReset);function scheduleReset(){requestAnimationFrame(update);}
 update();const cleanup=()=>{disposed=true;observer.disconnect();root.removeEventListener('reset',scheduleReset);cancelAnimationFrame(frame);for(const entry of entries.values())entry.destroy();entries.clear();roots.delete(root);};roots.set(root,cleanup);return cleanup;
}
