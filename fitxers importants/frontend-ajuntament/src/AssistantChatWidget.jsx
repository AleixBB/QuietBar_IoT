import React, { useState, useEffect, useRef } from 'react';
import { Bot, MessageSquare, RotateCcw, Send, X } from 'lucide-react';

const QUICK_QUESTIONS = [
  "Quin bar ha fet més soroll l'última setmana?",
  'Quan acostuma a fer més soroll?',
  'Quins bars estan en alerta ara?',
  'Quin tipus de soroll predomina avui?'
];

function renderFormattedText(text) {
  const lines = String(text || '').split('\n');
  return lines.map((line, li) => {
    const parts = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
    return (
      <div key={li} className={line.trim() === '' ? 'h-2' : ''}>
        {parts.map((part, pi) => {
          if (part.startsWith('**') && part.endsWith('**')) {
            return (
              <strong key={pi} className="font-semibold text-[#0f172a]">
                {part.slice(2, -2)}
              </strong>
            );
          }
          if (part.startsWith('`') && part.endsWith('`')) {
            return (
              <span key={pi} className="px-1 py-0.5 rounded bg-[#f1f3f7] text-[#1d4ed8] text-[12px] font-medium">
                {part.slice(1, -1)}
              </span>
            );
          }
          return <React.Fragment key={pi}>{part}</React.Fragment>;
        })}
      </div>
    );
  });
}

const INITIAL_MESSAGE = {
  id: 'welcome',
  role: 'assistant',
  text:
    "Hola! Sóc l'assistent de QuietVenue per a l'Ajuntament.\nPuc consultar en temps real les dades dels 64 bars, les alertes d'avui, els límits vigents i l'històric real de 14 dies (en horari d'Espanya)."
};

export default function AssistantChatWidget({ backendUrl }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState({ mode: 'local', model: 'QuietVenue Analytics Engine' });
  const [messages, setMessages] = useState([INITIAL_MESSAGE]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const scrollRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    fetch(`${backendUrl}/api/assistant/status`)
      .then((r) => r.json())
      .then((d) => {
        if (d && d.ok) setStatus(d);
      })
      .catch(() => {});
  }, [backendUrl]);

  useEffect(() => {
    if (open && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [open, messages, sending]);

  useEffect(() => {
    if (open && inputRef.current) {
      setTimeout(() => inputRef.current?.focus(), 60);
    }
  }, [open]);

  const sendMessage = async (rawText) => {
    const text = String(rawText ?? input).trim();
    if (!text || sending) return;

    const userMsg = { id: `u-${Date.now()}`, role: 'user', text };
    const nextMessages = [...messages, userMsg];
    setMessages(nextMessages);
    setInput('');
    setSending(true);

    try {
      const historyPayload = nextMessages
        .filter((m) => m.id !== 'welcome')
        .slice(-8)
        .map((m) => ({ role: m.role, text: m.text }));

      const res = await fetch(`${backendUrl}/api/assistant/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text, history: historyPayload })
      });
      const data = await res.json();

      if (res.ok && data?.reply) {
        setMessages((prev) => [
          ...prev,
          {
            id: `a-${Date.now()}`,
            role: 'assistant',
            text: data.reply,
            mode: data.mode,
            generatedAtSpain: data.generatedAtSpain
          }
        ]);
      } else {
        throw new Error(data?.error || 'Error del servidor');
      }
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          id: `err-${Date.now()}`,
          role: 'assistant',
          text: 'No s’ha pogut connectar amb el servidor de consultes en aquest moment. Torna-ho a provar d’aquí a un instant.'
        }
      ]);
    } finally {
      setSending(false);
    }
  };

  const resetChat = () => {
    setMessages([INITIAL_MESSAGE]);
    setInput('');
  };

  const modeLabel =
    status.mode === 'gemini'
      ? 'Gemini IA'
      : status.mode === 'groq'
      ? 'Groq IA'
      : 'Analítica local';

  return (
    <>
      {open && (
        <section
          aria-label="Assistent QuietVenue"
          className="fixed bottom-20 right-4 sm:right-5 z-[1100] w-[calc(100vw-2rem)] sm:w-[400px] max-h-[min(580px,74vh)] bg-white border border-[#e2e6ee] rounded-xl shadow-2xl flex flex-col overflow-hidden"
        >
          {/* Capçalera */}
          <div className="px-4 py-3 bg-[#0f172a] text-white flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-[#1d4ed8] flex items-center justify-center shrink-0">
                <Bot className="w-4 h-4 text-white" />
              </div>
              <div className="min-w-0">
                <h3 className="text-[14px] font-bold leading-tight truncate">Assistent QuietVenue</h3>
                <p className="text-[11px] text-slate-300 truncate">{modeLabel}</p>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={resetChat}
                title="Reiniciar conversa"
                className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition-colors duration-150 cursor-pointer"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                title="Tancar assistent"
                className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition-colors duration-150 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Missatges */}
          <div ref={scrollRef} className="flex-1 overflow-y-auto p-4 space-y-3 bg-[#f6f7f9]">
            {messages.map((m) => (
              <div
                key={m.id}
                className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[88%] rounded-xl px-3.5 py-2.5 text-[13px] leading-relaxed tabular-nums ${
                    m.role === 'user'
                      ? 'bg-[#1d4ed8] text-white'
                      : 'bg-white border border-[#e2e6ee] text-[#334155] shadow-2xs'
                  }`}
                >
                  {m.role === 'user' ? m.text : renderFormattedText(m.text)}
                </div>
                {m.generatedAtSpain && (
                  <span className="text-[10px] text-[#64748b] mt-1 px-1 tabular-nums">
                    Actualitzat: {m.generatedAtSpain} (Espanya)
                  </span>
                )}
              </div>
            ))}

            {sending && (
              <div className="flex items-start">
                <div className="bg-white border border-[#e2e6ee] rounded-xl px-3.5 py-2 text-[13px] text-[#64748b]">
                  Analitzant dades del servidor...
                </div>
              </div>
            )}

            {messages.length <= 2 && !sending && (
              <div className="pt-1 space-y-1.5">
                <span className="text-[11px] font-semibold text-[#64748b] block">
                  Consultes ràpides:
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_QUESTIONS.map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => sendMessage(q)}
                      className="text-left text-[12px] font-medium px-2.5 py-1.5 rounded-lg bg-white border border-[#e2e6ee] text-[#0f172a] hover:border-[#1d4ed8] hover:text-[#1d4ed8] transition-colors duration-150 cursor-pointer"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Entrada */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              sendMessage();
            }}
            className="p-3 bg-white border-t border-[#e2e6ee] flex items-center gap-2 shrink-0"
          >
            <input
              ref={inputRef}
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Pregunta sobre soroll, hores punta o bars..."
              className="flex-1 bg-[#f6f7f9] border border-[#e2e6ee] rounded-lg px-3 py-2 text-[13px] text-[#0f172a] placeholder-[#64748b] focus:outline-none focus:border-[#1d4ed8]"
            />
            <button
              type="submit"
              disabled={!input.trim() || sending}
              aria-label="Enviar consulta"
              className="w-9 h-9 rounded-lg bg-[#1d4ed8] text-white flex items-center justify-center hover:bg-[#1e40af] disabled:opacity-45 disabled:cursor-not-allowed transition-colors duration-150 shrink-0 cursor-pointer"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </section>
      )}

      {/* Botó flotant inferior dret */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={open ? 'Tancar assistent QuietVenue' : 'Obrir assistent QuietVenue'}
        aria-expanded={open}
        className="fixed bottom-5 right-5 z-[1100] h-12 px-4 rounded-xl bg-[#1d4ed8] hover:bg-[#1e40af] text-white shadow-lg flex items-center gap-2 text-[13px] font-semibold transition-colors duration-150 cursor-pointer"
      >
        {open ? <X className="w-4 h-4 shrink-0" /> : <MessageSquare className="w-4 h-4 shrink-0" />}
        <span>{open ? 'Tancar' : 'Assistent'}</span>
      </button>
    </>
  );
}
