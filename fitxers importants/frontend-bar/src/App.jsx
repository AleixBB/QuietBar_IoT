import React, { useState, useEffect, useRef } from 'react';
import { io } from 'socket.io-client';
import {
  Volume2,
  Bell,
  CheckCircle2,
  Cpu,
  Move,
  Plus,
  Save,
  Sparkles,
  MapPin,
  ExternalLink,
  LayoutDashboard,
  History,
  ShieldAlert,
  BatteryFull,
  BatteryMedium,
  BatteryLow,
  Armchair,
  Car,
  Music,
  MessageSquare
} from 'lucide-react';
import HistoryChartCard from './HistoryChartCard';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ReferenceLine
} from 'recharts';

const DEV_PORTS = ['5173', '5174', '5175', '5176'];
const IS_DEV = DEV_PORTS.includes(window.location.port);
const BACKEND_URL =
  import.meta.env.VITE_BACKEND_URL || (IS_DEV ? 'http://localhost:4000' : window.location.origin);
const AJUNTAMENT_URL = IS_DEV ? 'http://localhost:5176' : '/ajuntament/';
const PORTAL_URL = 'https://quietvenue-backend-uab-avdfehandwdrf3dm.spaincentral-01.azurewebsites.net/';

const spainTimeSecFmt = new Intl.DateTimeFormat('ca-ES', {
  timeZone: 'Europe/Madrid',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
});

function formatSpainTimeSec(timestamp, fallback) {
  if (!timestamp) return fallback;
  const dt = new Date(timestamp);
  if (Number.isNaN(dt.getTime())) return fallback;
  return spainTimeSecFmt.format(dt);
}

const api = (path, method = 'POST', body) =>
  fetch(`${BACKEND_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function StatusPill({ status }) {
  if (status === 'alert') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] font-semibold bg-red-50 text-red-700 border border-red-200">
        <span className="w-2 h-2 rounded-full bg-[#dc2626]" />
        Alerta
      </span>
    );
  }
  if (status === 'warning') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
        <span className="w-2 h-2 rounded-full bg-[#d97706]" />
        Avís
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
      <span className="w-2 h-2 rounded-full bg-[#059669]" />
      Calma
    </span>
  );
}

export default function App() {
  const [state, setState] = useState(null);
  const [venueId, setVenueId] = useState('ven-001');
  const [tableId, setTableId] = useState('T1');
  const [activeTab, setActiveTab] = useState('dashboard'); // 'dashboard' | 'history' | 'alerts'
  const [demoMode, setDemoMode] = useState(false);
  const [lastHistoryEvent, setLastHistoryEvent] = useState(null);
  const [notice, setNotice] = useState(null);

  // Edició de distribució (drag & drop)
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({});
  const [dragId, setDragId] = useState(null);
  const [addOpen, setAddOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newZone, setNewZone] = useState('');
  const [newSeats, setNewSeats] = useState(4);
  const planRef = useRef(null);

  useEffect(() => {
    fetch(`${BACKEND_URL}/api/state`)
      .then((r) => r.json())
      .then(setState)
      .catch((e) => console.error('Error connectant amb el backend:', e));

    const s = io(BACKEND_URL);
    s.on('state:sync', setState);
    s.on('thresholds:updated', (t) => {
      const scopeLabel = t.venueName ? ` (${t.venueName})` : ' (Global)';
      setNotice(
        `L'Ajuntament ha actualitzat els límits${scopeLabel}: Alerta a ${t.soundAlertAdc} ADC (${t.soundAlertDba} dBA) | Vibració ${t.motionAlertMs2} m/s²`
      );
      setTimeout(() => setNotice(null), 8000);
    });
    s.on('history:updated', setLastHistoryEvent);
    s.on('telemetry:update', (p) =>
      setState((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          venues: prev.venues.map((v) =>
            v.id !== p.venueId
              ? v
              : {
                  ...v,
                  tables: v.tables.map((t) => (t.id === p.table.id ? p.table : t)),
                  summary: p.venueSummary || v.summary
                }
          ),
          pocTelemetryHistory: p.pocHistoryPoint
            ? [...prev.pocTelemetryHistory.slice(-59), p.pocHistoryPoint]
            : prev.pocTelemetryHistory,
          edgeConnection: p.edgeConnection || prev.edgeConnection
        };
      })
    );
    s.on('city:heartbeat', (p) =>
      setState((prev) => (prev ? { ...prev, venues: p.venues, edgeConnection: p.edgeConnection } : prev))
    );
    s.on('alert:new', (a) =>
      setState((prev) => (prev ? { ...prev, alertsLog: [a, ...prev.alertsLog.slice(0, 49)] } : prev))
    );
    s.on('alerts:updated', (alertsLog) => setState((prev) => (prev ? { ...prev, alertsLog } : prev)));
    return () => s.disconnect();
  }, []);

  if (!state) {
    return (
      <div className="min-h-screen bg-[#f6f7f9] flex items-center justify-center p-6">
        <div className="soft-card p-8 flex flex-col items-center gap-3 text-center max-w-sm">
          <img
            src={`${import.meta.env.BASE_URL}logo-qv.png`}
            alt="QuietVenue Logo"
            className="w-12 h-12 object-contain"
          />
          <h2 className="text-lg font-bold text-[#0f172a]">QuietBar</h2>
          <p className="text-sm text-[#64748b]">Connectant amb el servei IoT en temps real...</p>
        </div>
      </div>
    );
  }

  const venue = state.venues.find((v) => v.id === venueId) || state.venues[0];
  const s = venue.summary || {};
  const th = s.thresholds || state.thresholds;
  const tables = venue.tables.map((t) => (draft[t.id] ? { ...t, ...draft[t.id] } : t));
  const selected = tables.find((t) => t.id === tableId) || tables[0];
  const poc = tables.find((t) => t.isPhysicalPoC) || tables[0];
  const zones = [...(s.zoneStats || [])].sort((a, b) => b.avgDba - a.avgDba);
  const alerts = state.alertsLog.filter((a) => a.venueId === venue.id);
  const pending = alerts.filter((a) => !a.acknowledged);
  const edge = state.edgeConnection;

  const onPlanMove = (e) => {
    if (!editing || !dragId || !planRef.current) return;
    const r = planRef.current.getBoundingClientRect();
    const x = clamp(Math.round(((e.clientX - r.left) / r.width) * 100), 6, 94);
    const y = clamp(Math.round(((e.clientY - r.top) / r.height) * 100), 9, 91);
    const zone = venue.zones.find((z) => x >= z.x && x <= z.x + z.w && y >= z.y && y <= z.y + z.h);
    setDraft((d) => ({
      ...d,
      [dragId]: { x, y, zoneId: zone ? zone.id : tables.find((t) => t.id === dragId)?.zoneId }
    }));
  };

  const saveLayout = async () => {
    await api(`/api/venues/${venue.id}/tables`, 'PUT', { tables });
    setEditing(false);
    setDragId(null);
    setDraft({});
  };

  const addTable = async (e) => {
    e.preventDefault();
    const zone = venue.zones.find((z) => z.id === newZone) || venue.zones[0];
    const n = venue.tables.length + 1;
    await api(`/api/venues/${venue.id}/tables`, 'PUT', {
      tables: [
        ...tables,
        {
          id: `T${n}`,
          name: newName.trim() || `Taula ${n}`,
          sensorId: `QB-NODE-0${n}`,
          zoneId: zone.id,
          x: Math.round(zone.x + zone.w / 2),
          y: Math.round(zone.y + zone.h / 2),
          seats: Number(newSeats)
        }
      ]
    });
    setAddOpen(false);
    setNewName('');
  };

  const scenario = (name) =>
    api('/api/simulate/poc', 'POST', { venueId: venue.id, tableId: poc.id, scenario: name });
  const toggleDemo = () =>
    api('/api/simulate/poc', 'POST', { demoSimulationActive: !edge.demoSimulationActive });
  const ack = (id) => api(`/api/alerts/${id}/ack`);

  const renderZonesCard = () => (
    <div className="soft-card p-6 flex flex-col justify-between h-full">
      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-[15px] font-bold text-[#0f172a]">
            Soroll per zones del bar
          </h3>
          <span className="text-[12px] text-[#64748b] font-medium">Temps real</span>
        </div>

        <div className="divide-y divide-[#e2e6ee]">
          {zones.map((z) => {
            const dotCls =
              z.status === 'alert'
                ? 'bg-[#dc2626]'
                : z.status === 'warning'
                ? 'bg-[#d97706]'
                : 'bg-[#059669]';

            return (
              <div
                key={z.id}
                className="flex items-center justify-between py-3 first:pt-1 last:pb-1"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${dotCls}`} />
                  <div className="min-w-0">
                    <h4 className="text-[13px] font-semibold text-[#0f172a] truncate">{z.name}</h4>
                    <p className="text-[12px] text-[#64748b] tabular-nums">{z.tableCount} taules</p>
                  </div>
                </div>

                <div className="text-right tabular-nums shrink-0">
                  <span className="text-[14px] font-bold text-[#0f172a] block">{z.avgDba} dBA</span>
                  <span className="text-[12px] text-[#64748b]">{z.avgAdc} ADC</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="pt-3.5 mt-3.5 border-t border-[#e2e6ee] flex items-center justify-between text-[13px] text-[#475569] tabular-nums">
        <span>
          Pic màxim: <strong className="text-[#0f172a]">{s.maxDba} dBA</strong>
        </span>
        <span className="text-[#059669] font-semibold">{s.complianceScore}% compliment</span>
      </div>
    </div>
  );

  const renderSelectedSensorCard = () => (
    <div className="soft-card p-6 space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-lg font-bold text-[#0f172a]">{selected.name}</h3>
          <p className="text-[13px] text-[#64748b] tabular-nums">
            ID: {selected.sensorId} · {selected.seats} cadires
          </p>
        </div>
        <StatusPill status={selected.status} />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-[#e2e6ee] border border-[#e2e6ee] rounded-lg bg-[#f6f7f9] tabular-nums">
        <div className="p-3.5">
          <span className="text-[#64748b] block text-[12px]">Nivell acústic</span>
          <strong className="font-display text-lg font-bold text-[#0f172a] mt-0.5 block">{selected.dBA} dBA</strong>
          <span className="block text-[12px] text-[#64748b]">{selected.soundAdc} ADC</span>
        </div>
        <div className="p-3.5">
          <span className="text-[#64748b] block text-[12px]">Vibració MPU-6050</span>
          <strong className="font-display text-lg font-bold text-[#4f46e5] mt-0.5 block">
            {Number(selected.accelMs2).toFixed(2)} m/s²
          </strong>
          <span className="block text-[12px] text-[#64748b]">
            {selected.source === 'hardware_live' ? 'Placa real' : 'Simulació'}
          </span>
        </div>
        <div className="p-3.5">
          <span className="text-[#64748b] block text-[12px]">Bateria node</span>
          <strong className="font-display text-lg font-bold text-[#059669] mt-0.5 block">
            {selected.battery ?? 90}%
          </strong>
          <span className="block text-[12px] text-[#64748b]">
            ~{Math.round(((selected.battery ?? 90) / 100) * 48)} dies
          </span>
        </div>
      </div>

      <div className="px-3.5 py-2.5 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee] text-[13px] flex flex-wrap items-center justify-between gap-2 tabular-nums">
        <span className="text-[#475569] font-medium">
          {selected.causeLabel} · IA: <strong className="text-[#0f172a]">{selected.aiSoundClass || 'Veu'}</strong>
        </span>
        <span className="font-semibold text-[#1d4ed8]">{selected.currentIntervalMs} ms</span>
      </div>
    </div>
  );

  const renderBatteryListCard = () => {
    const avgBattery = tables.length
      ? Math.round(tables.reduce((acc, t) => acc + (t.battery ?? 90), 0) / tables.length)
      : 90;
    const lowCount = tables.filter((t) => (t.battery ?? 90) < 30).length;

    return (
      <div className="soft-card p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-lg font-bold text-[#0f172a] flex items-center gap-2">
              <BatteryFull className="w-4 h-4 text-[#059669]" />
              <span>Estat de bateria dels dispositius ({tables.length} nodes)</span>
            </h3>
            <p className="text-[13px] text-[#64748b] mt-0.5">
              Autonomia nominal de 40 a 52 dies per càrrega · Clica un dispositiu per inspeccionar-lo
            </p>
          </div>

          <div className="flex items-center gap-2 tabular-nums">
            <span
              className={`px-2.5 py-1 rounded-md text-[12px] font-semibold border ${
                lowCount > 0
                  ? 'bg-red-50 text-red-700 border-red-200'
                  : 'bg-emerald-50 text-emerald-700 border-emerald-200'
              }`}
            >
              {lowCount > 0 ? `${lowCount} bateria baixa` : 'Energia òptima'}
            </span>
            <span className="px-2.5 py-1 rounded-md text-[12px] font-semibold bg-[#f1f3f7] text-[#0f172a] border border-[#e2e6ee]">
              Mitjana: {avgBattery}%
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          {tables.map((t) => {
            const bat = Math.max(0, Math.min(100, Number(t.battery ?? 90)));
            const isSel = t.id === selected.id;
            const zoneName = venue.zones.find((z) => z.id === t.zoneId)?.name || 'Terrassa';
            const estDays = Math.max(1, Math.round((bat / 100) * 48));

            const barColor =
              bat > 80 ? 'bg-[#059669]' : bat >= 30 ? 'bg-[#d97706]' : 'bg-[#dc2626]';
            const textColor =
              bat > 80 ? 'text-[#059669]' : bat >= 30 ? 'text-[#d97706]' : 'text-[#dc2626]';
            const BatIcon = bat > 80 ? BatteryFull : bat >= 30 ? BatteryMedium : BatteryLow;

            return (
              <div
                key={`bat-${t.id}`}
                onClick={() => setTableId(t.id)}
                className={`p-4 rounded-lg border cursor-pointer transition-colors duration-150 space-y-2.5 ${
                  isSel
                    ? 'bg-[#eff6ff] border-[#1d4ed8]'
                    : 'bg-[#f6f7f9] border-[#e2e6ee] hover:bg-white'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[13px] font-semibold text-[#0f172a] truncate">{t.name}</span>
                      {t.isPhysicalPoC && (
                        <span className="text-[11px] font-semibold bg-[#1d4ed8] text-white px-1.5 py-0.5 rounded">
                          PoC
                        </span>
                      )}
                    </div>
                    <p className="text-[12px] text-[#64748b] truncate tabular-nums">
                      {t.sensorId} · {zoneName}
                    </p>
                  </div>

                  <div className={`flex items-center gap-1 text-[13px] font-bold shrink-0 tabular-nums ${textColor}`}>
                    <BatIcon className="w-4 h-4" />
                    <span>{bat}%</span>
                  </div>
                </div>

                <div className="w-full h-1.5 rounded-full bg-[#e2e6ee] overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-[width] duration-300 ${barColor}`}
                    style={{ width: `${bat}%` }}
                  />
                </div>

                <div className="flex items-center justify-between text-[12px] text-[#64748b] tabular-nums">
                  <span className="inline-flex items-center gap-1.5">
                    <span className={`w-1.5 h-1.5 rounded-full ${t.source === 'hardware_live' ? 'bg-[#059669]' : 'bg-[#0891b2]'}`} />
                    {t.source === 'hardware_live' ? 'Placa live' : 'Actiu'}
                  </span>
                  <span>~{estDays} dies restants</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const renderChartCard = () => (
    <div className="soft-card p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[15px] font-bold text-[#0f172a]">
            Telemetria sonora i vibració (Taula 1)
          </h3>
          <p className="text-[13px] text-[#64748b]">
            Corbes en viu del sensor Grove (ADC) i acceleròmetre MPU-6050 (m/s²)
          </p>
        </div>
        <div className="flex items-center gap-4 text-[12px] font-medium text-[#475569]">
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#0891b2]" /> Soroll
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[#4f46e5]" /> Vibració
          </span>
        </div>
      </div>

      <div className="h-56">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart
            data={(state.pocTelemetryHistory || []).map((pt) => ({
              ...pt,
              timeLabel: formatSpainTimeSec(pt.timestamp, pt.timeLabel)
            }))}
            margin={{ top: 8, right: 8, left: 10, bottom: 0 }}
          >
            <defs>
              <linearGradient id="cyanGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#0891b2" stopOpacity={0.25} />
                <stop offset="95%" stopColor="#0891b2" stopOpacity={0.0} />
              </linearGradient>
              <linearGradient id="indigoGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#4f46e5" stopOpacity={0.2} />
                <stop offset="95%" stopColor="#4f46e5" stopOpacity={0.0} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke="#e2e6ee" strokeDasharray="3 3" vertical={false} />
            <XAxis
              dataKey="timeLabel"
              tick={{ fill: '#64748b', fontSize: 11 }}
              axisLine={{ stroke: '#e2e6ee' }}
              tickLine={false}
              minTickGap={35}
            />
            <YAxis
              yAxisId="sound"
              orientation="left"
              domain={[0, (dataMax) => Math.max(75, th.soundAlertAdc + 25, Math.ceil((dataMax || 0) * 1.15))]}
              tick={{ fill: '#0891b2', fontSize: 11, fontWeight: 600 }}
              axisLine={false}
              tickLine={false}
              width={62}
              tickFormatter={(v) => `${v} ADC`}
            />
            <YAxis
              yAxisId="vibration"
              orientation="right"
              domain={[0, (dataMax) => Math.max(3, Number(((dataMax || 0) * 1.25).toFixed(1)))]}
              tick={{ fill: '#4f46e5', fontSize: 11, fontWeight: 600 }}
              axisLine={false}
              tickLine={false}
              width={60}
              tickFormatter={(v) => `${v} m/s²`}
            />
            <Tooltip
              contentStyle={{
                background: '#ffffff',
                border: '1px solid #e2e6ee',
                borderRadius: 10,
                boxShadow: '0 4px 16px rgba(15,23,42,0.08)',
                fontSize: 12
              }}
            />
            <ReferenceLine
              yAxisId="sound"
              y={th.soundWarningAdc}
              stroke="#d97706"
              strokeDasharray="4 4"
              label={{ value: 'Avís', fill: '#d97706', fontSize: 11 }}
            />
            <ReferenceLine
              yAxisId="sound"
              y={th.soundAlertAdc}
              stroke="#dc2626"
              strokeDasharray="4 4"
              label={{ value: 'Alerta', fill: '#dc2626', fontSize: 11 }}
            />
            <Area
              yAxisId="sound"
              type="monotone"
              dataKey="soundAdc"
              name="Soroll (ADC)"
              stroke="#0891b2"
              strokeWidth={2.5}
              fill="url(#cyanGrad)"
              isAnimationActive={false}
            />
            <Area
              yAxisId="vibration"
              type="monotone"
              dataKey="accelMs2"
              name="Vibració (m/s²)"
              stroke="#4f46e5"
              strokeWidth={2}
              fill="url(#indigoGrad)"
              isAnimationActive={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  );

  const renderSimulatorAndAlertsCard = (expandedList = false) => (
    <div className="soft-card p-6 flex flex-col justify-between">
      <div>
        {demoMode && (
          <div className="mb-5 pb-5 border-b border-[#e2e6ee]">
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-[15px] font-bold text-[#0f172a] flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[#1d4ed8]" />
                <span>Simulador de proves PoC</span>
              </h3>
              <button
                onClick={toggleDemo}
                className="text-[12px] text-[#1d4ed8] font-semibold hover:underline cursor-pointer"
              >
                Auto-Demo: {edge.demoSimulationActive ? 'ON' : 'OFF'}
              </button>
            </div>
            <p className="text-[13px] text-[#64748b] mb-3">
              Simula lectures sobre la Taula 1 PoC si no tens la placa connectada:
            </p>

            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => scenario('calm')}
                className="soft-pill px-3 py-2 text-[12px] font-semibold text-[#059669] bg-emerald-50/70 border-emerald-200 hover:bg-emerald-100/80 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Calma (12 ADC)</span>
              </button>
              <button
                onClick={() => scenario('warning_chatter')}
                className="soft-pill px-3 py-2 text-[12px] font-semibold text-[#d97706] bg-amber-50/70 border-amber-200 hover:bg-amber-100/80 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <MessageSquare className="w-3.5 h-3.5" />
                <span>Avís veu alta</span>
              </button>
              <button
                onClick={() => scenario('alert_chatter')}
                className="soft-pill px-3 py-2 text-[12px] font-semibold text-[#dc2626] bg-red-50/70 border-red-200 hover:bg-red-100/80 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Volume2 className="w-3.5 h-3.5" />
                <span>Alerta soroll fort</span>
              </button>
              <button
                onClick={() => scenario('alert_drag')}
                className="soft-pill px-3 py-2 text-[12px] font-semibold text-[#4f46e5] bg-indigo-50/70 border-indigo-200 hover:bg-indigo-100/80 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Armchair className="w-3.5 h-3.5" />
                <span>Arrossegar cadira</span>
              </button>
              <button
                onClick={() => scenario('alert_traffic')}
                className="soft-pill px-3 py-2 text-[12px] font-semibold text-[#0891b2] bg-sky-50/70 border-sky-200 hover:bg-sky-100/80 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Car className="w-3.5 h-3.5" />
                <span>Trànsit</span>
              </button>
              <button
                onClick={() => scenario('alert_music')}
                className="soft-pill px-3 py-2 text-[12px] font-semibold text-[#6d28d9] bg-violet-50/70 border-violet-200 hover:bg-violet-100/80 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Music className="w-3.5 h-3.5" />
                <span>Música</span>
              </button>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between mb-3">
          <h4 className="text-[15px] font-bold text-[#0f172a] flex items-center gap-2">
            <Bell className="w-4 h-4 text-[#dc2626]" />
            <span>Avisos per atendre</span>
          </h4>
          <span className="text-[12px] font-semibold text-[#dc2626] tabular-nums">{pending.length} pendents</span>
        </div>

        <div className={`space-y-2 overflow-y-auto pr-1 ${expandedList ? 'max-h-[440px]' : demoMode ? 'max-h-40' : 'max-h-72'}`}>
          {alerts.length === 0 ? (
            <p className="text-[13px] text-[#64748b] py-2">Cap incidència activa.</p>
          ) : (
            (expandedList ? alerts : alerts.slice(0, 5)).map((alt) => (
              <div
                key={alt.id}
                className={`p-3 rounded-lg flex items-center justify-between gap-2 text-[13px] border transition-colors duration-150 ${
                  alt.acknowledged
                    ? 'bg-[#f6f7f9] border-[#e2e6ee] opacity-60'
                    : alt.level === 'alert'
                    ? 'bg-red-50/60 border-red-200'
                    : 'bg-amber-50/60 border-amber-200'
                }`}
              >
                <div className="min-w-0">
                  <span className="font-semibold text-[#0f172a] block truncate">
                    {alt.tableName} · {alt.zoneName}
                  </span>
                  <span className="block text-[12px] text-[#475569] tabular-nums">
                    {alt.causeLabel} · {alt.dBA} dBA ({alt.soundAdc} ADC) · {alt.accelMs2} m/s²
                  </span>
                </div>
                {!alt.acknowledged ? (
                  <button
                    onClick={() => ack(alt.id)}
                    className="btn-mint px-3 py-1.5 text-[12px] font-semibold shrink-0 cursor-pointer"
                  >
                    Atendre
                  </button>
                ) : (
                  <span className="text-[12px] text-[#059669] font-semibold shrink-0">Atès</span>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );

  const renderFloorPlanCard = () => (
    <div className="soft-card p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-[15px] font-bold text-[#0f172a]">
            Distribució de taules i sensors del bar
          </h3>
          <p className="text-[13px] text-[#64748b]">
            Clica una taula per inspeccionar-ne el sensor. Activa &quot;Moure taules&quot; per reorganitzar la terrassa.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {!editing ? (
            <button
              onClick={() => setEditing(true)}
              className="soft-pill px-3.5 py-2 text-[13px] font-medium flex items-center gap-1.5 cursor-pointer"
            >
              <Move className="w-3.5 h-3.5" />
              <span>Moure taules</span>
            </button>
          ) : (
            <div className="flex gap-2">
              <button
                onClick={saveLayout}
                className="btn-periwinkle px-3.5 py-2 text-[13px] font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>Desar plànol</span>
              </button>
              <button
                onClick={() => {
                  setEditing(false);
                  setDraft({});
                }}
                className="soft-pill px-3 py-2 text-[13px] font-medium cursor-pointer"
              >
                Cancel·lar
              </button>
            </div>
          )}
        </div>
      </div>

      <div
        ref={planRef}
        onPointerMove={onPlanMove}
        onPointerUp={() => setDragId(null)}
        className={`relative h-[440px] sm:h-[480px] blueprint-grid rounded-xl border border-[#e2e6ee] overflow-hidden select-none ${
          editing ? 'cursor-crosshair' : ''
        }`}
      >
        {(s.zoneStats || venue.zones).map((z) => (
          <div
            key={z.id}
            style={{ left: `${z.x}%`, top: `${z.y}%`, width: `${z.w}%`, height: `${z.h}%` }}
            className={`absolute rounded-xl border-2 border-dashed p-3 pointer-events-none transition-colors duration-200 ${
              z.status === 'alert'
                ? 'border-[#dc2626]/45 bg-[#dc2626]/5'
                : z.status === 'warning'
                ? 'border-[#d97706]/45 bg-[#d97706]/5'
                : 'border-[#cbd5e1] bg-white/55'
            }`}
          >
            <span className="text-[11px] font-semibold text-[#475569] bg-white border border-[#e2e6ee] px-2.5 py-0.5 rounded-md">
              {z.name}
            </span>
          </div>
        ))}

        {tables.map((t) => {
          const k = clamp((t.dBA - 45) / 40, 0.15, 1);
          const r = 50 + k * 75;
          const col =
            t.status === 'alert'
              ? 'rgba(220, 38, 38, 0.20)'
              : t.status === 'warning'
              ? 'rgba(217, 119, 6, 0.16)'
              : 'rgba(8, 145, 178, 0.12)';
          return (
            <div
              key={`h-${t.id}`}
              style={{
                left: `${t.x}%`,
                top: `${t.y}%`,
                width: r * 2,
                height: r * 2,
                transform: 'translate(-50%,-50%)',
                background: `radial-gradient(circle, ${col} 0%, transparent 70%)`
              }}
              className="absolute rounded-full pointer-events-none"
            />
          );
        })}

        {tables.map((t) => {
          const isSel = t.id === selected.id;
          const isAlert = t.status === 'alert';
          const isWarn = t.status === 'warning';

          return (
            <button
              key={t.id}
              onPointerDown={(e) => {
                e.preventDefault();
                setTableId(t.id);
                if (editing) setDragId(t.id);
              }}
              style={{ left: `${t.x}%`, top: `${t.y}%`, transform: 'translate(-50%,-50%)' }}
              className={`absolute z-10 transition-transform duration-150 ${
                editing ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'
              }`}
            >
              <div
                className={`relative w-16 h-16 sm:w-20 sm:h-20 rounded-full flex flex-col items-center justify-center p-1.5 border tabular-nums transition-transform duration-150 ${
                  isAlert
                    ? 'bg-[#dc2626] border-[#b91c1c] text-white shadow-md'
                    : isWarn
                    ? 'bg-[#d97706] border-[#b45309] text-white shadow-md'
                    : 'bg-white text-[#0f172a] border-[#cbd5e1] shadow-sm'
                } ${isSel ? 'ring-2 ring-[#1d4ed8] ring-offset-2 scale-105' : ''}`}
              >
                {t.isPhysicalPoC && (
                  <span className="absolute -top-2 bg-[#1d4ed8] text-white text-[10px] font-semibold px-1.5 py-0.5 rounded shadow-xs">
                    PoC
                  </span>
                )}

                <span className="text-[11px] font-semibold opacity-85">{t.name.replace('Taula ', 'T')}</span>
                <span className="text-[15px] font-bold leading-none mt-0.5">{Math.round(t.dBA)}</span>
                <span className="text-[10px] opacity-80">{t.soundAdc}a</span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );

  const heroBorder =
    poc.status === 'alert'
      ? 'border-l-4 border-l-[#dc2626]'
      : poc.status === 'warning'
      ? 'border-l-4 border-l-[#d97706]'
      : 'border-l-4 border-l-[#0891b2]';

  return (
    <div className="min-h-screen p-4 sm:p-6 lg:p-8 flex flex-col justify-between max-w-[1600px] mx-auto">
      {notice && (
        <div className="mb-4 soft-card bg-amber-50 border-amber-200 px-5 py-3 flex items-center justify-between text-[13px] text-amber-900">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-[#d97706] shrink-0" />
            <span className="font-medium">{notice}</span>
          </div>
          <button onClick={() => setNotice(null)} className="text-[12px] text-amber-800 underline font-semibold cursor-pointer">
            Tancar
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[240px_1fr] gap-6 items-start">
        {/* SIDEBAR */}
        <aside className="soft-sidebar p-5 flex flex-col justify-between gap-6 lg:sticky lg:top-6">
          <div>
            <a
              href={PORTAL_URL}
              title="Anar a la pàgina principal de QuietVenue"
              className="flex items-center gap-3 px-2 py-2.5 mb-5 rounded-lg hover:bg-[#f6f7f9] transition-colors duration-150 group"
            >
              <img
                src={`${import.meta.env.BASE_URL}logo-qv.png`}
                alt="QuietVenue Logo"
                className="w-10 h-10 object-contain shrink-0 transition-transform duration-150 group-hover:scale-105"
              />
              <div>
                <h1 className="text-base font-bold text-[#0f172a]">QuietBar</h1>
                <p className="text-[12px] text-[#64748b]">Panell del local</p>
              </div>
            </a>

            <nav className="flex flex-wrap lg:flex-col gap-2">
              <button
                onClick={() => setActiveTab('dashboard')}
                className={`flex-1 lg:flex-none lg:w-full flex items-center justify-center lg:justify-start gap-2 px-3.5 py-2.5 text-[13px] font-semibold cursor-pointer whitespace-nowrap ${
                  activeTab === 'dashboard' ? 'btn-periwinkle' : 'text-[#475569] hover:bg-[#f1f3f7] rounded-lg transition-colors duration-150'
                }`}
              >
                <LayoutDashboard className="w-4 h-4 shrink-0" />
                <span>Dashboard</span>
              </button>

              <button
                onClick={() => setActiveTab('history')}
                className={`flex-1 lg:flex-none lg:w-full flex items-center justify-center lg:justify-start gap-2 px-3.5 py-2.5 text-[13px] font-semibold cursor-pointer whitespace-nowrap ${
                  activeTab === 'history' ? 'btn-periwinkle' : 'text-[#475569] hover:bg-[#f1f3f7] rounded-lg transition-colors duration-150'
                }`}
              >
                <History className="w-4 h-4 shrink-0" />
                <span>Històric</span>
              </button>

              <button
                onClick={() => setActiveTab('alerts')}
                className={`flex-1 lg:flex-none lg:w-full flex items-center justify-center lg:justify-between gap-2 px-3.5 py-2.5 text-[13px] font-semibold cursor-pointer whitespace-nowrap ${
                  activeTab === 'alerts' ? 'btn-periwinkle' : 'text-[#475569] hover:bg-[#f1f3f7] rounded-lg transition-colors duration-150'
                }`}
              >
                <span className="flex items-center gap-2">
                  <Bell className="w-4 h-4 shrink-0" />
                  <span>Avisos staff</span>
                </span>
                {pending.length > 0 && (
                  <span className="px-1.5 py-0.5 rounded bg-[#dc2626] text-white text-[11px] font-bold tabular-nums shrink-0">
                    {pending.length}
                  </span>
                )}
              </button>
            </nav>
          </div>

          <div className="space-y-3 pt-4 border-t border-[#e2e6ee]">
            <div className="p-3 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee] text-[12px]">
              <div className="flex items-center gap-1.5 text-[#0f172a] font-semibold mb-0.5">
                <Cpu className="w-3.5 h-3.5 text-[#1d4ed8]" />
                <span>Hardware PoC</span>
              </div>
              <p className="text-[#64748b]">
                {edge.connected ? 'Placa física live' : 'Mode demo suau actiu'}
              </p>
            </div>

            <a
              href={AJUNTAMENT_URL}
              className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-[13px] font-semibold text-[#0f172a] bg-white border border-[#e2e6ee] hover:bg-[#f1f3f7] transition-colors duration-150"
            >
              <span>Portal Ajuntament</span>
              <ExternalLink className="w-3.5 h-3.5 text-[#64748b]" />
            </a>
          </div>
        </aside>

        {/* MAIN */}
        <main className="space-y-6 min-w-0">
          <header className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <h2 className="text-2xl font-bold text-[#0f172a] tracking-tight">
                {activeTab === 'dashboard' && 'Monitorització del local'}
                {activeTab === 'history' && 'Històric 14 dies · Sensors reals'}
                {activeTab === 'alerts' && 'Avisos staff i telemetria'}
              </h2>
              <p className="text-[13px] text-[#64748b] mt-0.5 truncate">
                {venue.name} · {venue.address}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="bg-white border border-[#e2e6ee] rounded-lg px-3 py-1.5 flex items-center gap-2 text-[13px] font-medium">
                <MapPin className="w-3.5 h-3.5 text-[#1d4ed8] shrink-0" />
                <select
                  value={venueId}
                  onChange={(e) => {
                    setVenueId(e.target.value);
                    const v = state.venues.find((item) => item.id === e.target.value);
                    if (v && v.tables[0]) setTableId(v.tables[0].id);
                  }}
                  className="bg-transparent text-[#0f172a] focus:outline-none cursor-pointer max-w-[200px]"
                >
                  {state.venues.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="px-3 py-1.5 rounded-lg text-[13px] font-medium border border-[#e2e6ee] bg-white text-[#475569] flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full ${edge.connected ? 'bg-[#059669]' : 'bg-[#0891b2]'}`} />
                <span>{edge.connected ? 'PoC live' : 'Demo activa'}</span>
              </div>

              <button
                onClick={() => {
                  setNewZone(venue.zones[0]?.id);
                  setAddOpen(true);
                }}
                className="btn-mint px-3.5 py-2 text-[13px] font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Afegir taula</span>
              </button>

              <button
                type="button"
                onClick={() => setDemoMode((prev) => !prev)}
                className={`px-3.5 py-2 rounded-lg text-[13px] font-semibold flex items-center gap-1.5 cursor-pointer border ${
                  demoMode
                    ? 'btn-periwinkle border-transparent'
                    : 'soft-pill text-[#475569] border-[#e2e6ee]'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Demo {demoMode ? 'ON' : 'OFF'}</span>
              </button>
            </div>
          </header>

          {activeTab === 'dashboard' && (
            <>
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                {/* Instrument PoC principal */}
                <div className={`lg:col-span-7 soft-card p-6 sm:p-7 flex flex-col justify-between min-h-[290px] ${heroBorder}`}>
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-[#1d4ed8]">
                        Sensor PoC real · Taula 1
                      </span>
                      <span className="text-[13px] text-[#64748b] tabular-nums">
                        GATT notify: <strong className="text-[#0f172a]">{poc.currentIntervalMs} ms</strong>
                      </span>
                    </div>

                    <div className="mt-5 flex flex-wrap items-baseline gap-3 tabular-nums">
                      <span className="font-display text-6xl font-bold text-[#0f172a] tracking-tight leading-none">
                        {Math.round(poc.dBA)}
                      </span>
                      <span className="text-xl font-semibold text-[#64748b]">dBA</span>
                      <div className="ml-auto">
                        <StatusPill status={poc.status} />
                      </div>
                    </div>

                    <p className="text-[14px] text-[#475569] mt-3 tabular-nums">
                      {poc.causeLabel} · Límits: Avís a {th.soundWarningAdc} ADC | Alerta a {th.soundAlertAdc} ADC
                    </p>
                  </div>

                  <div className="grid grid-cols-3 divide-x divide-[#e2e6ee] border border-[#e2e6ee] rounded-lg bg-[#f6f7f9] mt-6 tabular-nums">
                    <div className="p-3.5">
                      <span className="text-[#64748b] block text-[12px] font-medium">
                        Sensor de soroll Grove
                      </span>
                      <span className="font-display text-lg font-bold text-[#0891b2] mt-0.5 block">
                        {poc.soundAdc} ADC
                      </span>
                    </div>
                    <div className="p-3.5">
                      <span className="text-[#64748b] block text-[12px] font-medium">
                        MPU-6050 vibració
                      </span>
                      <span className="font-display text-lg font-bold text-[#4f46e5] mt-0.5 block">
                        {Number(poc.accelMs2).toFixed(2)} m/s²
                      </span>
                    </div>
                    <div className="p-3.5">
                      <span className="text-[#64748b] block text-[12px] font-medium">
                        Bateria estimada
                      </span>
                      <span className="font-display text-lg font-bold text-[#059669] mt-0.5 block">
                        {poc.battery || 96}%
                      </span>
                    </div>
                  </div>
                </div>

                <div className="lg:col-span-5">{renderZonesCard()}</div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                <div className="lg:col-span-7">{renderChartCard()}</div>
                <div className="lg:col-span-5">{renderSimulatorAndAlertsCard(false)}</div>
              </div>

              {renderFloorPlanCard()}

              {renderBatteryListCard()}
            </>
          )}

          {activeTab === 'history' && (
            <>
              <HistoryChartCard
                backendUrl={BACKEND_URL}
                venue={venue}
                showVenueSelector={false}
                thresholds={th}
                lastHistoryEvent={lastHistoryEvent}
              />
              {renderSelectedSensorCard()}
            </>
          )}

          {activeTab === 'alerts' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <div className="lg:col-span-6">{renderSimulatorAndAlertsCard(true)}</div>
              <div className="lg:col-span-6">{renderChartCard()}</div>
            </div>
          )}
        </main>
      </div>

      {/* MODAL NOVA TAULA */}
      {addOpen && (
        <div
          className="fixed inset-0 z-50 bg-[#0f172a]/40 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setAddOpen(false)}
        >
          <form
            onSubmit={addTable}
            onClick={(e) => e.stopPropagation()}
            className="soft-card p-6 sm:p-7 w-full max-w-md space-y-4 rounded-2xl"
          >
            <h3 className="text-lg font-bold text-[#0f172a]">Nova taula i sensor</h3>
            <div>
              <label className="text-[13px] font-medium text-[#475569] block mb-1">Nom</label>
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={`Taula ${venue.tables.length + 1}`}
                className="w-full bg-[#f6f7f9] border border-[#e2e6ee] rounded-lg px-3.5 py-2 text-sm text-[#0f172a] focus:outline-none focus:border-[#1d4ed8]"
              />
            </div>
            <div>
              <label className="text-[13px] font-medium text-[#475569] block mb-1">Zona</label>
              <select
                value={newZone}
                onChange={(e) => setNewZone(e.target.value)}
                className="w-full bg-[#f6f7f9] border border-[#e2e6ee] rounded-lg px-3.5 py-2 text-sm text-[#0f172a] focus:outline-none focus:border-[#1d4ed8]"
              >
                {venue.zones.map((z) => (
                  <option key={z.id} value={z.id}>
                    {z.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-[13px] font-medium text-[#475569] block mb-1">Cadires</label>
              <input
                type="number"
                min={2}
                max={12}
                value={newSeats}
                onChange={(e) => setNewSeats(e.target.value)}
                className="w-full bg-[#f6f7f9] border border-[#e2e6ee] rounded-lg px-3.5 py-2 text-sm text-[#0f172a] focus:outline-none focus:border-[#1d4ed8]"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setAddOpen(false)}
                className="soft-pill px-4 py-2 text-[13px] font-medium cursor-pointer"
              >
                Cancel·lar
              </button>
              <button type="submit" className="btn-periwinkle px-4 py-2 text-[13px] font-semibold cursor-pointer">
                Crear taula
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
