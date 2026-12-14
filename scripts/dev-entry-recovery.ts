import type { Plugin } from "vite";

/** A dev-server restart can drop the entry request before Vite's HMR client loads. */
export function devEntryRecovery(): Plugin {
  return {
    name: "sbp-dev-entry-recovery",
    apply: "serve",
    transformIndexHtml: {
      order: "pre",
      handler() {
        return [
          {
            tag: "script",
            injectTo: "head-prepend",
            children: `(() => {
            const key = 'sbp.dev-entry-retries';
            let timer;
            const observer = new MutationObserver(() => {
              if (!document.querySelector('#root .app')) return;
              clearTimeout(timer);
              sessionStorage.removeItem(key);
              observer.disconnect();
            });
            observer.observe(document.documentElement, {childList:true, subtree:true});
            window.addEventListener('error', event => {
              const script = event.target;
              if (!(script instanceof HTMLScriptElement) || script.type !== 'module' ||
                  !script.src.startsWith(location.origin + '/') || document.querySelector('#root .app') || timer) return;
              const root = document.getElementById('root');
              const attempts = Number(sessionStorage.getItem(key) || 0);
              if (root) {
                const message = document.createElement('div');
                message.style.cssText = 'padding:24px;font:13px Segoe UI,sans-serif;color:#f1f3ed;background:#161816;min-height:100vh;box-sizing:border-box';
                message.textContent = attempts < 4 ? 'Восстанавливаем интерфейс…' : 'Не удалось загрузить интерфейс. Проверьте сервер разработки.';
                if (attempts >= 4) {
                  const retry = document.createElement('button');
                  retry.textContent = 'Повторить загрузку';
                  retry.onclick = () => {sessionStorage.removeItem(key); location.reload();};
                  message.append(document.createElement('br'), retry);
                }
                root.replaceChildren(message);
              }
              if (attempts < 4) {
                sessionStorage.setItem(key, String(attempts + 1));
                timer = setTimeout(() => location.reload(), 1000 * 2 ** attempts);
              }
            }, true);
          })();`,
          },
        ];
      },
    },
  };
}
