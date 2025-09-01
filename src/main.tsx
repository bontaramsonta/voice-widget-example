import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { VoiceWidget } from "./components/VoiceWidget";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VoiceWidget
      apiUrl={"ws://localhost:7860"}
      protocol={"websocket"}
      onConnectionChange={(connected) => {
        console.log("WebSocket connection:", connected);
      }}
    />
  </StrictMode>,
);
