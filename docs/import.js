(() => {
  const section = document.getElementById("subscription");
  const title = document.getElementById("origin");
  const help = document.getElementById("instructions");
  const button = document.getElementById("open");
  const instructions = help.textContent;
  const share = document.getElementById("share-tool");
  const source = document.getElementById("source");
  const copy = document.getElementById("copy");
  const status = document.getElementById("share-result");
  const initial = status.textContent;
  const prefix = "sbp://import?url=";
  const landing = "https://silenceremember.github.io/sbp-app/#url=";

  function parse(link) {
    try {
      if (!/^https:\/\/[^/?#]+/i.test(link) || /[\s\p{Cc}\p{Bidi_Control}\\"]|%(?![\da-f]{2})/iu.test(link)) return;
      const url = new URL(link);
      if (url.protocol !== "https:" || url.port === "0" || url.username || url.password || link.split("/")[2].includes("@")) return;
      if (link.includes("#") && (
        !/\/s\/[a-zA-Z0-9_-]{43}\/manifest\.json$/.test(url.pathname) ||
        !/^#sha256=[a-fA-F0-9]{64}$/.test(url.hash) || link.includes("?")
      )) return;
      const encoded = encodeURIComponent(link);
      if (prefix.length + encoded.length > 8192) return;
      return { origin: url.origin, encoded };
    } catch {
      // Do not display exception messages. Some browsers include the full URL.
    }
  }

  function validateInput() {
    const value = source.value.trim();
    const invalid = !!value && !parse(value);
    copy.disabled = !value || invalid;
    source.setAttribute("aria-invalid", String(invalid));
    delete status.dataset.success;
    status.textContent = invalid ? "Проверьте HTTPS-ссылку на подписку. Логин и пароль в адресе не допускаются." : initial;
  }

  async function copyLink(event) {
    if (!event.isTrusted || copy.disabled || share.hidden) return;
    const parsed = parse(source.value.trim());
    if (!parsed) return;
    copy.disabled = true;
    source.readOnly = true;
    try {
      await navigator.clipboard.writeText(landing + parsed.encoded);
      source.value = "";
      status.dataset.success = "";
      status.textContent = "Ссылка скопирована. Вставьте её в личный чат владельца устройства.";
    } catch {
      status.textContent = "Разрешите браузеру копировать в буфер обмена и повторите попытку.";
      copy.disabled = false;
    } finally {
      source.readOnly = false;
    }
  }
  source.addEventListener("input", validateInput);
  source.addEventListener("keydown", (event) => {
    if (event.key === "Enter") void copyLink(event);
  });
  copy.addEventListener("click", copyLink);
  window.addEventListener("pagehide", () => {
    source.value = "";
    validateInput();
  });

  // The fragment never goes to the hosting server. Keep it out of DOM attributes,
  // local storage and the browser history entry, even for malformed links.
  function readFragment() {
    source.value = "";
    validateInput();
    share.hidden = location.hash !== "#share";
    if (!share.hidden) {
      button.onclick = null;
      section.hidden = true;
      return;
    }
    if (!location.hash.startsWith("#url=")) return;
    const raw = location.hash.slice(5);
    section.hidden = false;
    button.hidden = true;
    button.onclick = null;
    title.textContent = "Не удалось открыть подписку";
    help.textContent = "Запросите у провайдера новую ссылку или вставьте исходную HTTPS-ссылку на вкладке «Профили».";
    try {
      history.replaceState(null, "", location.pathname + location.search);
      if (raw.length > 8192 || /[&#]/.test(raw)) return;
      const parsed = parse(decodeURIComponent(raw));
      if (!parsed) return;
      const target = prefix + parsed.encoded;
      title.textContent = "Подписка с " + parsed.origin;
      help.textContent = instructions;
      button.onclick = (event) => {
        if (event.isTrusted) location.assign(target);
      };
      button.hidden = false;
    } catch {
      // Do not display exception messages. Some browsers include the full URL.
    }
  }
  readFragment();
  window.addEventListener("hashchange", readFragment);
})();
