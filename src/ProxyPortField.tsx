import { CircleCheck, CircleAlert, LoaderCircle } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { call } from "./api";
import type { ConnectionMode } from "./connectionModes";
import { SettingLabel } from "./SettingHint";
import "./ProxyPortField.css";

type PortCheck = {
  status: "free" | "owned" | "lan" | "busy" | "restricted" | "unknown";
  active_port: number | null;
  auto_select: boolean;
};

type Props = {
  value: number;
  mode: ConnectionMode;
  onChange: (port: number) => void;
};

function usePortCheck(port: number, valid: boolean) {
  const [result, setResult] = useState<(PortCheck & { port: number }) | null>(null);

  useEffect(() => {
    setResult(null);
    if (!valid) return;
    let disposed = false;
    let pending = false;
    let timer: number;

    async function check() {
      if (disposed || pending || document.hidden) return;
      window.clearTimeout(timer);
      pending = true;
      try {
        const reply = await call<PortCheck>("check_proxy_port", { port });
        if (!disposed) setResult({ ...reply, port });
      } catch {
        if (!disposed) {
          setResult({ port, status: "unknown", active_port: null, auto_select: false });
        }
      } finally {
        pending = false;
        if (!disposed) timer = window.setTimeout(check, 3000);
      }
    }

    timer = window.setTimeout(check, 300);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [port, valid]);

  return valid && result?.port === port ? result : null;
}

function portMessage(result: PortCheck | null, mode: ConnectionMode) {
  if (!result) return "Проверка порта";
  switch (result.status) {
    case "owned":
      return `SBP использует порт ${result.active_port}`;
    case "free":
      return "Порт свободен";
    case "lan":
      return "Этот порт занят прокси SBP для локальной сети";
    case "busy":
    case "restricted": {
      const state = result.status === "busy" ? "Порт занят" : "Порт занят или недоступен";
      return result.auto_select && mode !== "manual"
        ? `${state}, при подключении SBP выберет свободный порт`
        : `${state}, укажите другой порт`;
    }
    default:
      return "Не удалось проверить порт";
  }
}

export function validProxyPort(value: number) {
  return Number.isInteger(value) && value >= 1024 && value <= 65535;
}

export function ProxyPortField({ value, mode, onChange }: Props) {
  const description = useId();
  const valid = validProxyPort(value);
  const result = usePortCheck(value, valid);
  const warning = !valid || (result && !["free", "owned"].includes(result.status));

  return (
    <label className="setting-row">
      <SettingLabel hint="По умолчанию локальный прокси HTTP и SOCKS5 использует адрес 127.0.0.1:10808">
        Порт SOCKS5 и HTTP
      </SettingLabel>
      <span className="proxy-port-field">
        <input
          aria-label="Порт локального прокси"
          aria-describedby={description}
          aria-invalid={!valid || undefined}
          type="number"
          min={1024}
          max={65535}
          required
          value={value || ""}
          onChange={event => onChange(Number(event.target.value))}
        />
        <span id={description} className="proxy-port-status" role="status" aria-atomic="true">
          <span className={warning ? "proxy-port-warning" : "proxy-port-state"}>
            {warning ? <CircleAlert size={13} aria-hidden="true" /> : result
              ? <CircleCheck size={13} aria-hidden="true" /> : <LoaderCircle className="spin" size={13} aria-hidden="true" />}
            {valid ? portMessage(result, mode) : "Укажите целое число от 1024 до 65535"}
          </span>
          {result?.active_port != null && result.active_port !== value && (
            <span>Сейчас SBP использует порт {result.active_port}</span>
          )}
        </span>
      </span>
    </label>
  );
}
