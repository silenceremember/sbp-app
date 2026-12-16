import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import "./style.css";
import "./components.css";
import "./portable.css";
import "./select.css";
import "./settings.css";
import "./switch.css";
import "./android.css";
import "./compact.css";
import "./compact-settings.css";
import "./workspace.css";
import "./connection-orb.css";
import "./table-dividers.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
