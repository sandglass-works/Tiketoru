/** 画面の入口。index.html の #root に描く。 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./app.css";
import { App } from "./App.tsx";

const root = document.getElementById("root");
if (root === null) throw new Error("index.html に #root が無い");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
