// Isolated sign-in form tests. No network, actual subscriptions or account actions.
import { chromium } from "@playwright/test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
const fill = await readFile(new URL("../src-tauri/src/premium_login.js", import.meta.url), "utf8");
const sample = "vpn://test-placeholder";
const official = "https://cp.amnezia.org";
const form = '<form><input placeholder="vpn://..." type="text"><input type="checkbox"><button type="submit">Войти</button></form>';
const reactForm = form.replace("<form>", `<form action="javascript:throw new Error('React form unexpectedly submitted.')">`).replace("<input ", '<input name="code" ');
const browser = await chromium.launch({ channel: "msedge", headless:true });
try {
  const page = await browser.newPage();
  let requests=0;
  await page.route("**/*",route => {
    requests++;
    return route.fulfill({ contentType:"text/html", body:"<!doctype html><body></body>" });
  });
  const fixtures = [
    [official+"/ru/login",form,true],
    [official+"/ru/login",reactForm,true],
    [official+"/ru/login",reactForm.replace("throw new Error", "alert"),false],
    [official+"/ru/login",reactForm.replace('name="code"', 'name="other"'),false],
    [official+"/ru",form,true],
    [official+"/ru/other",form,false],
    ["https://cp.amnezia.org.invalid/ru/login",form,false],
    ["https://cp.amnezia.org:8443/ru/login",form,false],
    [official+"/ru/login",form+form,false],
    [official+"/ru/login",form.replace("<form>",'<form action="https://example.invalid">'),false],
    [official+"/ru/login",form.replace('<input placeholder','<input value="typed" placeholder'),false],
    [official+"/ru/login",form.replace('<input placeholder','<input hidden placeholder'),false],
  ];
  for (const [url,markup,expected] of fixtures) {
    await page.goto(url);
    await page.evaluate(({markup,delay})=>{
      globalThis.changed=0;
      globalThis.submits=0;
      document.addEventListener("input",()=>changed++);
      document.addEventListener("submit",e=>{ e.preventDefault(); submits++; });
      const mount=()=>{document.body.innerHTML=markup};
      if(delay) setTimeout(()=>{history.pushState(null,"","/ru/login");mount()},50);
      else mount();
    },{markup,delay:url.endsWith("/ru")});
    const before=requests;
    await page.evaluate("("+fill+")("+JSON.stringify(sample)+")");
    if (expected) await page.waitForFunction(()=>globalThis.changed===1,null,{timeout:2000});
    const result=await page.evaluate(value=>({
      matched:document.querySelector("input").value===value,
      changed, submits, consent:document.querySelector("[type=checkbox]").checked,
      stored:localStorage.length+sessionStorage.length
    }),sample);
    assert.deepEqual(result,{matched:expected,changed:Number(expected),submits:0,consent:false,stored:0});
    assert.equal(requests,before);
  }
  console.log("OK",fixtures.length,"isolated Premium form cases");
} finally { await browser.close(); }
