function fillAmneziaLogin(key) {
  "use strict";
  if (window !== window.top || location.origin !== "https://cp.amnezia.org") return;
  const end = performance.now() + 10000;
  function fill() {
    // The provider initially renders /ru, then mounts its login form.
    if (location.origin !== "https://cp.amnezia.org" || performance.now() >= end) return;
    const path = location.pathname.replace(/\/$/, "");
    if (path !== "/ru" && path !== "/ru/login") return;
    const fields = document.querySelectorAll('form input[placeholder^="vpn://"]');
    if (path === "/ru" || !fields.length) return setTimeout(fill, 100);
    if (fields.length !== 1) return;
    const input = fields[0];
    const form = input.form;
    if (!form || !form.querySelector('button[type="submit"]') || input.value ||
        input.disabled || input.readOnly || !input.getClientRects().length) return;
    // React sets this inert action on forms handled by an onSubmit callback.
    // Accept only this literal on the provider's code input, never arbitrary JS.
    const reactForm = input.name === "code" &&
      form.getAttribute("action") === "javascript:throw new Error('React form unexpectedly submitted.')";
    if (!reactForm && new URL(form.action, location.href).origin !== location.origin) return;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    input.autocomplete = "off";
    input.style.setProperty("-webkit-text-security", "disc");
    set.call(input, key);
    key = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    // Do not change consent, "remember me", or press the sign-in button.
  }
  fill();
}
