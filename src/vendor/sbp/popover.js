// One lifecycle for anchored selects, menus, address lists and nested QR views.
let sequence=0;
const active=new Set(),roots=new WeakMap();
let pointerAnchors=new Set();
export function consumePopoverToggle(anchor){const open=pointerAnchors.has(anchor);pointerAnchors.delete(anchor);return open;}
export function ownsPopoverEvent(owner,event){return event.composedPath().some(el=>el?.hasAttribute?.('data-ui-popover')&&owner.contains(el));}
export function closePopoversWithin(owner){for(const entry of [...active])if(owner.contains(entry.element))entry.close();}
function installRoot(root){
 let state=roots.get(root);if(state){state.users++;return ()=>releaseRoot(root);}
 const scroll=event=>{for(const entry of [...active])if((root.nodeType===9||entry.root===root)&&!event.composedPath().includes(entry.element)&&entry.anchorMoved())entry.close();};
 root.addEventListener('scroll',scroll,true);roots.set(root,{users:1,scroll});return ()=>releaseRoot(root);
}
function releaseRoot(root){const state=roots.get(root);if(state&&!--state.users){root.removeEventListener('scroll',state.scroll,true);roots.delete(root);}}
export function bindPopover(element,anchor,{align='start',minWidth=0,maxHeight=Infinity,beside=null,onClose=()=>{}}={}){
 const doc=element.ownerDocument,root=anchor.getRootNode(),release=installRoot(root),releaseDocument=root===doc?()=>{}:installRoot(doc),lifetime=new AbortController();
 let opened=false,destroyed=false,anchorRect=null;
 element.classList.add('ui-popover');element.setAttribute('data-ui-popover','');element.setAttribute('popover','auto');
 if(!element.id)element.id='ui-popover-'+(++sequence);
 const previousControls=anchor.getAttribute('aria-controls');if(!previousControls)anchor.setAttribute('aria-controls',element.id);
 anchor.setAttribute('aria-expanded','false');
 const entry={element,anchor,root,close,anchorMoved(){const rect=anchor.getBoundingClientRect();return anchorRect&&['top','left','width','height'].some(key=>Math.abs(rect[key]-anchorRect[key])>.5);}};
 function position(){
  if(!element.matches(':popover-open'))return;
  const rect=anchor.getBoundingClientRect(),width=doc.defaultView.innerWidth,height=doc.defaultView.innerHeight,margin=8,gap=4;
  if(minWidth)element.style.width=Math.min(Math.max(rect.width,minWidth),width-margin*2)+'px';
  element.style.maxHeight=Math.max(0,Math.min(maxHeight,Math.max(height-rect.bottom-gap-margin,rect.top-gap-margin)))+'px';
  const w=element.offsetWidth,h=element.offsetHeight;
  let left=align==='end'?rect.right-w:rect.left,top=rect.bottom+gap+h<=height-margin?rect.bottom+gap:rect.top-h-gap;
  if(beside){const parent=beside.getBoundingClientRect();if(parent.right+w+gap+margin<=width){left=parent.right+gap;top=parent.top;}else if(parent.left-w-gap>=margin){left=parent.left-w-gap;top=parent.top;}}
  anchorRect=rect;
  element.style.left=Math.max(margin,Math.min(left,width-w-margin))+'px';element.style.top=Math.max(margin,Math.min(top,height-h-margin))+'px';
 }
 function finish(focus=false){if(!opened)return;opened=false;active.delete(entry);anchor.setAttribute('aria-expanded','false');if(focus&&anchor.isConnected&&!anchor.disabled)anchor.focus({preventScroll:true});onClose();}
 function close(focus=false){if(element.matches(':popover-open'))element.hidePopover();finish(focus);}
 function open(){if(destroyed||anchor.disabled||!anchor.isConnected)return;opened=true;active.add(entry);element.showPopover();anchor.setAttribute('aria-expanded','true');position();}
 function destroy(){if(destroyed)return;destroyed=true;close();lifetime.abort();release();releaseDocument();if(!previousControls&&anchor.getAttribute('aria-controls')===element.id)anchor.removeAttribute('aria-controls');}
 element.addEventListener('toggle',()=>{if(!element.matches(':popover-open'))finish();},{signal:lifetime.signal});
 return {open,close,position,destroy,get isOpen(){return opened&&element.matches(':popover-open');}};
}
if(typeof document!=='undefined'){
 document.addEventListener('pointerdown',event=>{const path=event.composedPath();pointerAnchors=new Set([...active].filter(e=>path.includes(e.anchor)).map(e=>e.anchor));},true);
 document.addEventListener('keydown',event=>{pointerAnchors.clear();if(event.key!=='Escape')return;const top=[...active].filter(entry=>entry.element.matches(':popover-open')).at(-1);if(top){event.preventDefault();event.stopPropagation();top.close(true);}},true);
 document.addEventListener('focusin',event=>{const path=event.composedPath();for(const entry of [...active].reverse())if(!path.includes(entry.anchor)&&!path.includes(entry.element))entry.close();});
 window.addEventListener('resize',()=>{for(const entry of [...active])entry.close();});
 window.SBPPopovers={ownsPopoverEvent,closePopoversWithin};
}

export function setupAddressPopovers(root){
 const entries=new Map();let frame=0;
 const refresh=()=>{frame=0;for(const element of root.querySelectorAll('[data-address-menu]'))if(!entries.has(element)){const anchor=element.previousElementSibling,overlay=bindPopover(element,anchor,{align:'end',maxHeight:300});anchor.onclick=()=>{if(consumePopoverToggle(anchor)||overlay.isOpen)overlay.close();else overlay.open();};entries.set(element,overlay);}for(const [element,overlay] of entries)if(!element.isConnected){overlay.destroy();entries.delete(element);}};
 const observer=new MutationObserver(()=>{if(!frame)frame=requestAnimationFrame(refresh);});observer.observe(root,{childList:true,subtree:true});refresh();
 return ()=>{observer.disconnect();cancelAnimationFrame(frame);for(const overlay of entries.values())overlay.destroy();entries.clear();};
}
