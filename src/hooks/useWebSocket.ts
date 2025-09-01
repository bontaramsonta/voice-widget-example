import { useRef, useState, useEffect, useCallback } from "react";

interface AudioDevice {
  deviceId: string;
  label: string;
}

interface WebSocketConfig {
  apiUrl: string;
  authToken?: string;
  webrtcIdPrefix?: string;
  onConnectionChange?: (connected: boolean) => void;
}

// Simple mulaw encoder/decoder implementation
function encodeMulaw(audioData: Float32Array): Uint8Array {
  const int16Data = new Int16Array(audioData.length);
  for (let i = 0; i < audioData.length; i++) {
    let s = audioData[i];
    if (s > 1) s = 1;
    if (s < -1) s = -1;
    int16Data[i] =
      s < 0 ? Math.max(s * 32768, -32768) : Math.min(s * 32767, 32767);
  }

  const mulawData = new Uint8Array(int16Data.length);
  for (let i = 0; i < int16Data.length; i++) {
    let sample = int16Data[i];
    const sign = (sample >> 8) & 0x80;
    if (sign) sample = -sample;
    if (sample > 32635) sample = 32635;

    sample = sample + 132;
    let exponent = 7;
    let expMask = 0x4000;
    for (let exp = 0; exp < 8; exp++) {
      if (sample <= expMask) {
        exponent = exp;
        break;
      }
      expMask <<= 1;
    }

    const mantissa = (sample >> (exponent + 3)) & 0x0f;
    mulawData[i] = ~(sign | (exponent << 4) | mantissa);
  }

  return mulawData;
}

function decodeMulaw(mulawData: Uint8Array): Int16Array {
  const linearData = new Int16Array(mulawData.length);
  for (let i = 0; i < mulawData.length; i++) {
    const mulawByte = ~mulawData[i];
    const sign = mulawByte & 0x80;
    const exponent = (mulawByte >> 4) & 0x07;
    const mantissa = mulawByte & 0x0f;

    let sample = (mantissa << 3) + 132;
    if (exponent > 0) {
      sample += 0x84;
      sample <<= exponent - 1;
    }

    linearData[i] = sign ? -sample : sample;
  }
  return linearData;
}

async function setupWebSocket(
  wsUrl: string,
  audioOutputElement: HTMLAudioElement | null,
  setIsConnected: React.Dispatch<React.SetStateAction<boolean>>,
  selectedInputDeviceId?: string,
  currentStreamRef?: React.MutableRefObject<MediaStream | null>,
  webrtcIdPrefix?: string,
  audioContextRef?: React.MutableRefObject<AudioContext | null>,
  outputContextRef?: React.MutableRefObject<AudioContext | null>,
  wsRef?: React.MutableRefObject<WebSocket | null>,
  processorRef?: React.MutableRefObject<ScriptProcessorNode | null>,
): Promise<void> {
  if (!audioOutputElement) {
    console.error(
      "Audio output element not found, but it's intentionally hidden.",
    );
  }

  try {
    console.log("Requesting microphone permissions...");
    const constraints: MediaStreamConstraints = {
      audio: selectedInputDeviceId
        ? {
            deviceId: { exact: selectedInputDeviceId },
            noiseSuppression: true,
            echoCancellation: true,
            autoGainControl: true,
          }
        : {
            noiseSuppression: true,
            echoCancellation: true,
            autoGainControl: true,
          },
    };

    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    console.log("Microphone access granted.");

    // Store the stream reference for later device switching
    if (currentStreamRef) {
      currentStreamRef.current = stream;
    }

    // Create audio contexts
    const inputSampleRate = 24000;
    const outputSampleRate = 24000;
    const audioContext = new AudioContext({ sampleRate: inputSampleRate });
    const outputContext = new AudioContext({ sampleRate: outputSampleRate });

    if (audioContextRef) audioContextRef.current = audioContext;
    if (outputContextRef) outputContextRef.current = outputContext;

    try {
      await audioContext.resume();
      await outputContext.resume();
    } catch (err) {
      console.error("AudioContext resume error", err);
      throw err;
    }

    // Setup audio processing
    const source = audioContext.createMediaStreamSource(stream);
    const processor = audioContext.createScriptProcessor(1024, 1, 1);
    source.connect(processor);
    processor.connect(audioContext.destination);

    if (processorRef) processorRef.current = processor;

    // Setup audio output
    const audioDestination = outputContext.createMediaStreamDestination();
    if (audioOutputElement) {
      audioOutputElement.srcObject = audioDestination.stream;
      audioOutputElement.play().catch((error) => {
        console.warn(
          "Audio autoplay failed:",
          error,
          "User interaction might be required.",
        );
      });
    }

    // Generate WebSocket ID
    const randomId = Math.random().toString(36).substring(7);
    const websocket_id =
      webrtcIdPrefix && webrtcIdPrefix.trim().length > 0
        ? `${webrtcIdPrefix}-${randomId}`
        : randomId;
    console.log("Generated WebSocket ID:", websocket_id);

    // Create WebSocket connection
    const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = new URL(wsUrl);
    const wsEndpoint = `${wsProtocol}//${url.host}/websocket/offer`;

    console.log(`Connecting to WebSocket: ${wsEndpoint}`);
    const ws = new WebSocket(wsEndpoint);

    if (wsRef) wsRef.current = ws;

    let framesSent = 0;
    let pingInterval: number;

    ws.onopen = () => {
      console.log("WebSocket connected");
      setIsConnected(true);

      // Send initial connection message
      ws.send(
        JSON.stringify({
          event: "start",
          websocket_id: websocket_id,
          audio: {
            encoding: "mulaw",
            sample_rate: inputSampleRate,
            channels: 1,
          },
        }),
      );

      // Setup ping interval
      pingInterval = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ event: "ping" }));
        }
      }, 5000);

      // Setup audio processing
      processor.onaudioprocess = (e) => {
        const inputData = e.inputBuffer.getChannelData(0);
        const mulawData = encodeMulaw(inputData);
        const base64Audio = btoa(
          String.fromCharCode.apply(null, Array.from(mulawData)),
        );

        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              event: "media",
              media: { payload: base64Audio },
            }),
          );
          framesSent++;
          if (framesSent % 100 === 0) {
            console.log(
              `Sent ${framesSent} media frames, bufferedAmount=${ws.bufferedAmount}`,
            );
          }
        }
      };
    };

    ws.onmessage = (event) => {
      const data = JSON.parse(event.data);

      if (data.event === "media") {
        const audioData = atob(data.media.payload);
        const mulawData = new Uint8Array(audioData.length);
        for (let i = 0; i < audioData.length; i++) {
          mulawData[i] = audioData.charCodeAt(i);
        }

        const linearData = decodeMulaw(mulawData);
        const audioBuffer = outputContext.createBuffer(
          1,
          linearData.length,
          outputSampleRate,
        );
        const channelData = audioBuffer.getChannelData(0);
        for (let i = 0; i < linearData.length; i++) {
          channelData[i] = linearData[i] / 32768.0;
        }

        const bufferSource = outputContext.createBufferSource();
        bufferSource.buffer = audioBuffer;
        bufferSource.connect(audioDestination);
        bufferSource.start();

        if (audioOutputElement && audioOutputElement.paused) {
          audioOutputElement.play().catch(() => {});
        }
      }
    };

    ws.onerror = (error) => {
      console.error("WebSocket error:", error);
      setIsConnected(false);
    };

    ws.onclose = (event) => {
      console.log("WebSocket closed:", event);
      setIsConnected(false);
      if (pingInterval) window.clearInterval(pingInterval);
    };
  } catch (error) {
    console.error("Error in WebSocket setup process:", error);
    if (error instanceof Error && error.name === "NotAllowedError") {
      alert(
        "Microphone access denied. Please allow microphone access in your browser settings.",
      );
    }
    setIsConnected(false);
  }
}

async function shutdownWebSocket(
  wsRef: React.MutableRefObject<WebSocket | null>,
  audioContextRef: React.MutableRefObject<AudioContext | null>,
  outputContextRef: React.MutableRefObject<AudioContext | null>,
  processorRef: React.MutableRefObject<ScriptProcessorNode | null>,
  setIsConnected: React.Dispatch<React.SetStateAction<boolean>>,
  currentStreamRef?: React.MutableRefObject<MediaStream | null>,
) {
  console.log("Shutting down WebSocket connection...");

  // Stop WebSocket
  if (wsRef.current) {
    try {
      wsRef.current.send(JSON.stringify({ event: "stop" }));
    } catch (e) {
      console.warn("Error sending stop message:", e);
    }
    wsRef.current.close();
    wsRef.current = null;
  }

  // Clean up audio processor
  if (processorRef.current) {
    processorRef.current.onaudioprocess = null;
    processorRef.current.disconnect();
    processorRef.current = null;
  }

  // Clean up audio contexts
  if (audioContextRef.current && audioContextRef.current.state !== "closed") {
    await audioContextRef.current.close();
    audioContextRef.current = null;
  }

  if (outputContextRef.current && outputContextRef.current.state !== "closed") {
    await outputContextRef.current.close();
    outputContextRef.current = null;
  }

  // Clean up current stream reference
  if (currentStreamRef?.current) {
    currentStreamRef.current.getTracks().forEach((track) => {
      track.stop();
    });
    currentStreamRef.current = null;
  }

  console.log("WebSocket connection closed and microphone access released.");
  setIsConnected(false);
}

export function useWebSocket(config: WebSocketConfig) {
  const audioOutputRef = useRef<HTMLAudioElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const outputContextRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const currentStreamRef = useRef<MediaStream | null>(null);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isConnected, setIsConnected] = useState(false);
  const [inputDevices, setInputDevices] = useState<AudioDevice[]>([]);
  const [outputDevices, setOutputDevices] = useState<AudioDevice[]>([]);
  const [selectedInputDeviceId, setSelectedInputDeviceId] =
    useState<string>("");
  const [selectedOutputDeviceId, setSelectedOutputDeviceId] =
    useState<string>("");

  const apiUrl = config.apiUrl;

  useEffect(() => {
    if (config.onConnectionChange) {
      config.onConnectionChange(isConnected);
    }
  }, [isConnected, config.onConnectionChange]);

  useEffect(() => {
    const enumerateDevices = async () => {
      try {
        await navigator.mediaDevices.getUserMedia({
          audio: {
            noiseSuppression: true,
            echoCancellation: true,
            autoGainControl: true,
          },
        });

        const devices = await navigator.mediaDevices.enumerateDevices();

        const inputDevs: AudioDevice[] = devices
          .filter((device) => device.kind === "audioinput")
          .map((device) => ({
            deviceId: device.deviceId,
            label: device.label || `Microphone ${device.deviceId.slice(0, 5)}`,
          }));

        const outputDevs: AudioDevice[] = devices
          .filter((device) => device.kind === "audiooutput")
          .map((device) => ({
            deviceId: device.deviceId,
            label: device.label || `Speaker ${device.deviceId.slice(0, 5)}`,
          }));

        setInputDevices(inputDevs);
        setOutputDevices(outputDevs);

        if (!selectedInputDeviceId && inputDevs.length > 0) {
          setSelectedInputDeviceId(inputDevs[0].deviceId);
        }
        if (!selectedOutputDeviceId && outputDevs.length > 0) {
          setSelectedOutputDeviceId(outputDevs[0].deviceId);
        }
      } catch (error) {
        console.error("Error enumerating devices:", error);
      }
    };

    enumerateDevices();

    return () => {
      console.log(
        "useWebSocket unmounting. Cleaning up WebSocket connection...",
      );
      if (wsRef.current && wsRef.current.readyState !== WebSocket.CLOSED) {
        wsRef.current.close();
        setIsConnected(false);
        console.log("WebSocket closed on unmount.");
      }
    };
  }, [apiUrl, config.authToken]);

  const handleInputDeviceChange = useCallback(
    async (deviceId: string) => {
      setSelectedInputDeviceId(deviceId);

      // If we're connected, we need to replace the input stream
      if (
        isConnected &&
        currentStreamRef.current &&
        audioContextRef.current &&
        processorRef.current
      ) {
        try {
          console.log(`Switching input device to: ${deviceId}`);

          // Get new stream with selected device
          const constraints: MediaStreamConstraints = {
            audio: deviceId
              ? {
                  deviceId: { exact: deviceId },
                  noiseSuppression: true,
                  echoCancellation: true,
                  autoGainControl: true,
                }
              : {
                  noiseSuppression: true,
                  echoCancellation: true,
                  autoGainControl: true,
                },
          };

          const newStream =
            await navigator.mediaDevices.getUserMedia(constraints);
          console.log("New microphone stream obtained.");

          // Stop old tracks
          currentStreamRef.current.getTracks().forEach((track) => {
            track.stop();
          });

          // Create new source and connect to existing processor
          const newSource =
            audioContextRef.current.createMediaStreamSource(newStream);
          newSource.connect(processorRef.current);

          // Update stream reference
          currentStreamRef.current = newStream;

          console.log("Audio input device changed successfully.");
        } catch (error) {
          console.error(
            "Error changing input device during connection:",
            error,
          );
          // Revert the device selection if it failed
          setSelectedInputDeviceId(selectedInputDeviceId);
        }
      }
    },
    [isConnected, selectedInputDeviceId],
  );

  const handleOutputDeviceChange = useCallback(async (deviceId: string) => {
    setSelectedOutputDeviceId(deviceId);
    if (audioOutputRef.current && audioOutputRef.current.setSinkId) {
      try {
        await audioOutputRef.current.setSinkId(deviceId);
        console.log(`Audio output device changed to: ${deviceId}`);
      } catch (error) {
        console.error("Error setting audio output device:", error);
      }
    }
  }, []);

  const handleToggleVoiceChat = useCallback(async () => {
    if (isConnected) {
      await shutdownWebSocket(
        wsRef,
        audioContextRef,
        outputContextRef,
        processorRef,
        setIsConnected,
        currentStreamRef,
      );
    } else {
      if (isConnecting) {
        console.log("Connection attempt already in progress.");
        return;
      }

      setIsConnecting(true);
      console.log("Attempting to start WebSocket voice chat setup...");
      try {
        await setupWebSocket(
          apiUrl,
          audioOutputRef.current,
          setIsConnected,
          selectedInputDeviceId,
          currentStreamRef,
          config.webrtcIdPrefix,
          audioContextRef,
          outputContextRef,
          wsRef,
          processorRef,
        );
      } catch (error) {
        console.error(
          "Error during setupWebSocket in handleToggleVoiceChat:",
          error,
        );
      } finally {
        setIsConnecting(false);
      }
    }
  }, [
    isConnected,
    isConnecting,
    apiUrl,
    config.webrtcIdPrefix,
    selectedInputDeviceId,
  ]);

  return {
    audioOutputRef,
    isConnecting,
    isConnected,
    inputDevices,
    outputDevices,
    selectedInputDeviceId,
    selectedOutputDeviceId,
    handleInputDeviceChange,
    handleOutputDeviceChange,
    handleToggleVoiceChat,
  };
}
