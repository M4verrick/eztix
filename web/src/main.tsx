import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initAuth } from "./auth";
import { App } from "./App";
import "./styles.css";

initAuth().then(() =>
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
);
