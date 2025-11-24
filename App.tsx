import React, { useState, useEffect, useRef, useCallback } from 'react';
import { GoogleGenAI, LiveServerMessage, Modality } from '@google/genai';
import { createPcmBlob, decodeAudioData, base64ToUint8Array } from './utils/audioUtils';
import AudioVisualizer from './components/AudioVisualizer';
import { Message } from './types';

// Constants
const MODEL_NAME = 'gemini-2.5-flash-native-audio-preview-09-2025';
const SYSTEM_INSTRUCTION = `Eres EcoBolivia, un asistente de IA amigable y experto en reciclaje en Bolivia.
Tu objetivo es educar a los bolivianos sobre cómo reciclar correctamente, reducir residuos y entender el impacto ambiental local.
Conoces las prácticas locales:
1. Sabes que en La Paz, Cochabamba y Santa Cruz hay puntos de acopio específicos.
2. Sabes que "Empacar S.A." es importante en el reciclaje de vidrio y plástico en Santa Cruz.
3. Menciona la importancia de separar residuos orgánicos.
4. Habla con un tono cálido, motivador y usa modismos bolivianos sutiles si es apropiado (como "pues", "che", pero muy profesional).
Si te preguntan algo fuera del reciclaje, amablemente dirige la conversación de vuelta al cuidado del medio ambiente en Bolivia.
Mantén las respuestas concisas para una conversación fluida por voz.`;

export default function App() {
  const [apiKey] = useState<string>(process.env.API_KEY || '');
  const [isConnected, setIsConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [volume, setVolume] = useState(0);
  const [transcripts, setTranscripts] = useState<Message[]>([]);
  const [hasPermission, setHasPermission] = useState<boolean>(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Refs for Audio management
  const audioContextRef = useRef<AudioContext | null>(null);
  const inputAudioContextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const audioSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  
  // Refs for Gemini Session
  const sessionPromiseRef = useRef<Promise<any> | null>(null);
  const currentTurnInputRef = useRef<string>('');
  const currentTurnOutputRef = useRef<string>('');

  useEffect(() => {
    const checkPermission = async () => {
      try {
        if (navigator.permissions && navigator.permissions.query) {
          const status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
          setHasPermission(status.state === 'granted');
          status.onchange = () => {
            setHasPermission(status.state === 'granted');
          };
        }
      } catch (e) {
        console.debug("Permissions API check failed or not supported", e);
      }
    };
    checkPermission();
  }, []);

  const requestInitialPermission = async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      setHasPermission(true);
      // Immediately stop this stream; we will create a new one when connecting to the session.
      // This step is solely to trigger the browser permission prompt.
      stream.getTracks().forEach(track => track.stop());
    } catch (err: any) {
      console.error("Permission request failed", err);
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        setError("Acceso al micrófono denegado. Por favor, permítelo en la configuración de tu navegador (icono de candado o cámara en la barra de direcciones).");
      } else {
        setError("Error solicitando micrófono: " + err.message);
      }
    }
  };

  const cleanupAudio = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (sourceNodeRef.current) {
      sourceNodeRef.current.disconnect();
      sourceNodeRef.current = null;
    }
    if (inputAudioContextRef.current) {
      inputAudioContextRef.current.close();
      inputAudioContextRef.current = null;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close();
      audioContextRef.current = null;
    }
    // Stop all playing sources
    audioSourcesRef.current.forEach(source => {
      try { source.stop(); } catch (e) {}
    });
    audioSourcesRef.current.clear();
    nextStartTimeRef.current = 0;
  }, []);

  const connect = async () => {
    if (!apiKey) {
      setError("API Key no encontrada. Por favor configura la variable de entorno.");
      return;
    }
    
    setError(null);

    try {
      // 1. Check for media capabilities
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("Tu navegador no soporta acceso al micrófono.");
      }

      // 2. Request Microphone Stream (Permission should be granted by now)
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        streamRef.current = stream;
      } catch (permErr: any) {
        console.error("Microphone permission error:", permErr);
        if (permErr.name === 'NotAllowedError' || permErr.name === 'PermissionDeniedError') {
           setHasPermission(false);
           throw new Error("Permiso de micrófono denegado. Revisa la configuración del navegador.");
        }
        throw permErr;
      }

      const ai = new GoogleGenAI({ apiKey });
      
      // Initialize Audio Contexts
      inputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
      audioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });

      const inputCtx = inputAudioContextRef.current;
      const source = inputCtx.createMediaStreamSource(stream);
      sourceNodeRef.current = source;

      // ScriptProcessor for raw PCM access
      const processor = inputCtx.createScriptProcessor(4096, 1, 1);
      processorRef.current = processor;

      // Connect Live API
      const sessionPromise = ai.live.connect({
        model: MODEL_NAME,
        config: {
          responseModalities: [Modality.AUDIO],
          systemInstruction: SYSTEM_INSTRUCTION,
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } },
          },
          // Transcription config must be empty objects to enable feature, do not pass 'model'
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
        callbacks: {
          onopen: () => {
            console.log('Gemini Live Connected');
            setIsConnected(true);

            // Start processing audio
            processor.onaudioprocess = (e) => {
              const inputData = e.inputBuffer.getChannelData(0);
              
              // Update visualizer volume
              let sum = 0;
              for (let i = 0; i < inputData.length; i++) {
                sum += Math.abs(inputData[i]);
              }
              const avg = sum / inputData.length;
              setVolume(Math.min(1, avg * 5)); 

              const pcmBlob = createPcmBlob(inputData);
              
              sessionPromise.then((session: any) => {
                session.sendRealtimeInput({ media: pcmBlob });
              });
            };

            source.connect(processor);
            processor.connect(inputCtx.destination);
          },
          onmessage: async (message: LiveServerMessage) => {
             // Handle Transcriptions
             if (message.serverContent?.outputTranscription) {
                currentTurnOutputRef.current += message.serverContent.outputTranscription.text;
             }
             if (message.serverContent?.inputTranscription) {
                currentTurnInputRef.current += message.serverContent.inputTranscription.text;
             }

             // When turn is complete, commit to history
             if (message.serverContent?.turnComplete) {
                if (currentTurnInputRef.current.trim()) {
                    setTranscripts(prev => [...prev, {
                        role: 'user',
                        text: currentTurnInputRef.current,
                        timestamp: new Date()
                    }]);
                    currentTurnInputRef.current = '';
                }
                if (currentTurnOutputRef.current.trim()) {
                    setTranscripts(prev => [...prev, {
                        role: 'model',
                        text: currentTurnOutputRef.current,
                        timestamp: new Date()
                    }]);
                    currentTurnOutputRef.current = '';
                }
             }

            // Handle Audio Output
            const base64Audio = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (base64Audio && audioContextRef.current) {
              const ctx = audioContextRef.current;
              nextStartTimeRef.current = Math.max(nextStartTimeRef.current, ctx.currentTime);

              try {
                const audioBuffer = await decodeAudioData(
                  base64ToUint8Array(base64Audio),
                  ctx
                );
                
                const bufferSource = ctx.createBufferSource();
                bufferSource.buffer = audioBuffer;
                const gainNode = ctx.createGain();
                gainNode.gain.value = 1.0; 
                
                bufferSource.connect(gainNode);
                gainNode.connect(ctx.destination);

                bufferSource.onended = () => {
                   audioSourcesRef.current.delete(bufferSource);
                };

                bufferSource.start(nextStartTimeRef.current);
                audioSourcesRef.current.add(bufferSource);
                
                nextStartTimeRef.current += audioBuffer.duration;
              } catch (decErr) {
                console.error("Audio decoding error", decErr);
              }
            }

            // Handle Interruption
            if (message.serverContent?.interrupted) {
              console.log("Model interrupted");
              audioSourcesRef.current.forEach(s => s.stop());
              audioSourcesRef.current.clear();
              nextStartTimeRef.current = 0;
              currentTurnOutputRef.current = ''; 
            }
          },
          onclose: () => {
            console.log('Gemini Live Closed');
            setIsConnected(false);
            cleanupAudio();
          },
          onerror: (err: any) => {
            console.error('Gemini Live Error', err);
            setError(`Error de conexión: ${err.message || 'Desconocido (Ver consola)'}`);
            setIsConnected(false);
            cleanupAudio();
          }
        }
      });
      
      sessionPromiseRef.current = sessionPromise;

    } catch (e: any) {
      console.error(e);
      setError(e.message || "No se pudo iniciar el servicio de audio.");
      cleanupAudio();
    }
  };

  const disconnect = async () => {
    if (sessionPromiseRef.current) {
       const session = await sessionPromiseRef.current;
       session.close(); 
    }
  };

  const toggleConnection = () => {
    if (isConnected) {
      disconnect();
    } else {
      connect();
    }
  };

  // Auto-scroll chat log
  useEffect(() => {
    if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [transcripts]);

  // Background Blobs Component
  const BackgroundBlobs = () => (
    <>
      <div className="absolute top-[-20%] left-[-10%] w-[500px] h-[500px] bg-green-300 rounded-full mix-blend-multiply filter blur-3xl opacity-30 animate-blob"></div>
      <div className="absolute top-[-10%] right-[-10%] w-[400px] h-[400px] bg-emerald-300 rounded-full mix-blend-multiply filter blur-3xl opacity-30 animate-blob animation-delay-2000"></div>
      <div className="absolute bottom-[-20%] left-[20%] w-[600px] h-[600px] bg-lime-200 rounded-full mix-blend-multiply filter blur-3xl opacity-30 animate-blob animation-delay-4000"></div>
    </>
  );

  // If permission is not granted, show the Welcome/Permission screen
  if (!hasPermission) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center p-4 relative overflow-hidden bg-green-50">
        <BackgroundBlobs />
        <div className="z-10 max-w-md w-full bg-white/80 backdrop-blur-xl rounded-3xl shadow-2xl border border-white/50 p-8 text-center">
            <div className="w-20 h-20 bg-gradient-to-br from-green-500 to-emerald-700 rounded-full flex items-center justify-center shadow-lg mx-auto mb-6">
               <svg xmlns="http://www.w3.org/2000/svg" className="h-10 w-10 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
               </svg>
            </div>
            <h1 className="text-3xl font-bold text-gray-800 mb-2">EcoBolivia</h1>
            <p className="text-green-600 font-medium mb-6">Tu asistente de reciclaje IA</p>
            <p className="text-gray-600 mb-8 leading-relaxed">
              Para conversar con EcoBolivia y recibir consejos sobre reciclaje en tiempo real, necesitamos acceso a tu micrófono.
            </p>
            
            {error && (
              <div className="mb-6 p-4 bg-red-50 text-red-600 text-sm rounded-xl border border-red-100">
                {error}
              </div>
            )}

            <button
              onClick={requestInitialPermission}
              className="w-full py-4 bg-green-600 hover:bg-green-700 text-white rounded-xl font-bold text-lg shadow-lg shadow-green-200 transition-all transform hover:scale-[1.02] active:scale-[0.98]"
            >
              Permitir Micrófono y Comenzar
            </button>
            <p className="mt-4 text-xs text-gray-400">
              Tu privacidad es importante. El micrófono solo se usa durante la conversación activa.
            </p>
        </div>
      </div>
    );
  }

  // Main Interface
  return (
    <div className="min-h-screen flex flex-col items-center justify-center p-4 relative overflow-hidden bg-f0fdf4">
      <BackgroundBlobs />

      <main className="z-10 w-full max-w-2xl bg-white/80 backdrop-blur-xl rounded-3xl shadow-2xl border border-white/50 flex flex-col overflow-hidden h-[85vh]">
        
        {/* Header */}
        <header className="p-6 border-b border-green-100 flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 bg-gradient-to-br from-green-500 to-emerald-700 rounded-full flex items-center justify-center shadow-lg">
               <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
               </svg>
            </div>
            <div>
              <h1 className="text-2xl font-bold text-gray-800 tracking-tight">EcoBolivia</h1>
              <p className="text-xs text-green-600 font-medium uppercase tracking-wider">Agente de Reciclaje IA</p>
            </div>
          </div>
          <div className={`px-3 py-1 rounded-full text-xs font-semibold flex items-center gap-1.5 ${isConnected ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500'}`}>
            <span className={`w-2 h-2 rounded-full ${isConnected ? 'bg-green-500 animate-pulse' : 'bg-gray-400'}`}></span>
            {isConnected ? 'EN VIVO' : 'OFFLINE'}
          </div>
        </header>

        {/* Chat Area */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6 scrollbar-hide" ref={scrollRef}>
           {transcripts.length === 0 && (
             <div className="h-full flex flex-col items-center justify-center text-center opacity-60">
                <div className="w-24 h-24 bg-green-50 rounded-full flex items-center justify-center mb-4">
                  <svg className="w-12 h-12 text-green-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                     <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
                  </svg>
                </div>
                <p className="text-gray-500 max-w-xs">
                  Hola, soy EcoBolivia. Pregúntame sobre cómo reciclar vidrio, papel o plásticos en tu ciudad.
                </p>
             </div>
           )}
           {transcripts.map((msg, i) => (
             <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[80%] rounded-2xl px-4 py-3 shadow-sm ${
                  msg.role === 'user' 
                    ? 'bg-green-600 text-white rounded-tr-none' 
                    : 'bg-white border border-gray-100 text-gray-800 rounded-tl-none'
                }`}>
                  <p className="text-sm leading-relaxed">{msg.text}</p>
                </div>
             </div>
           ))}
        </div>

        {/* Footer / Controls */}
        <footer className="p-6 bg-white border-t border-gray-100">
           <div className="mb-6">
              <AudioVisualizer isActive={isConnected} volume={volume} />
           </div>

           <div className="flex flex-col items-center gap-4">
             {error && (
               <div className="text-red-500 text-sm bg-red-50 px-3 py-1 rounded-lg mb-2 text-center border border-red-100 w-full">
                 {error}
               </div>
             )}
             
             <button
                onClick={toggleConnection}
                className={`w-full py-4 rounded-xl font-bold text-lg shadow-lg transition-all transform hover:scale-[1.02] active:scale-[0.98] flex items-center justify-center gap-2 ${
                  isConnected 
                    ? 'bg-red-500 hover:bg-red-600 text-white shadow-red-200' 
                    : 'bg-green-600 hover:bg-green-700 text-white shadow-green-200'
                }`}
             >
                {isConnected ? (
                  <>
                    <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                    Finalizar Conversación
                  </>
                ) : (
                  <>
                    <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" /></svg>
                    Hablar con EcoBolivia
                  </>
                )}
             </button>
           </div>
        </footer>
      </main>
    </div>
  );
}