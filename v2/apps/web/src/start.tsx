import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { loadRootView, rootView } from "./rootView.js";
import { startTheme } from "./theme/applyTheme.js";

// Before the first render, so a saved theme never flashes the default one.
startTheme();

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Missing #root element for the ZLI renderer.");

void loadRootView(window.location.search).then(() =>
  createRoot(rootElement).render(<StrictMode>{rootView(window.location.search)}</StrictMode>),
);
