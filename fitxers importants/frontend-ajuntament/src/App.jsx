import React, { useState, useEffect, useRef } from 'react';
import { io } from 'socket.io-client';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import {
  Volume2,
  Sliders,
  CheckCircle2,
  ExternalLink,
  ShieldCheck,
  MapPin,
  LayoutDashboard,
  Trophy,
  Save,
  RotateCcw,
  Eye,
  Cpu,
  Filter,
  History,
  MessageSquare,
  Armchair,
  Car,
  Music,
  Lock,
  X
} from 'lucide-react';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Cell } from 'recharts';
import HistoryChartCard from './HistoryChartCard';
import AssistantChatWidget from './AssistantChatWidget';

const DEV_PORTS = ['5173', '5174', '5175', '5176'];
const IS_DEV = DEV_PORTS.includes(window.location.port);
const BACKEND_URL =
  import.meta.env.VITE_BACKEND_URL || (IS_DEV ? 'http://localhost:4000' : window.location.origin);
const BAR_URL = IS_DEV ? 'http://localhost:5175' : '/bar/';
const PORTAL_URL = 'https://quietvenue-backend-uab-avdfehandwdrf3dm.spaincentral-01.azurewebsites.net/';
const THRESHOLDS_PASSWORD = 'sabade11';

function adcToDba(adc) {
  const val = Math.max(0, Number(adc) || 0);
  let dba;
  if (val <= 15) {
    dba = 38 + (val / 15) * 14;
  } else if (val <= 28) {
    dba = 52 + ((val - 15) / 13) * 13;
  } else if (val <= 40) {
    dba = 65 + ((val - 28) / 12) * 10;
  } else if (val <= 150) {
    dba = 75 + ((val - 40) / 110) * 18;
  } else {
    dba = Math.min(112, 93 + Math.log10(val - 149) * 6.5);
  }
  return Number(dba.toFixed(1));
}

function previewVenueStatus(venue, th) {
  const tables = venue.tables || [];
  let hasAlert = false;
  let hasWarn = false;
  tables.forEach((t) => {
    const soundAlert = t.soundAdc >= th.soundAlertAdc;
    const motionAlert = t.accelMs2 >= th.motionAlertMs2;
    const soundWarn = t.soundAdc >= th.soundWarningAdc && !soundAlert;
    const motionWarn = t.accelMs2 >= th.motionWarningMs2 && !motionAlert;
    if (soundAlert || motionAlert) hasAlert = true;
    else if (soundWarn || motionWarn) hasWarn = true;
  });
  return hasAlert ? 'alert' : hasWarn ? 'warning' : 'normal';
}

const PRESETS = {
  day: {
    label: 'Diürn',
    hours: '08–20 h',
    soundWarningAdc: 35,
    soundAlertAdc: 52,
    motionWarningMs2: 1.5,
    motionAlertMs2: 2.5,
    normalIntervalMs: 3000,
    alertIntervalMs: 500,
    quietTimeRequiredMs: 5000
  },
  evening: {
    label: 'Vespre',
    hours: '20–23 h (PoC)',
    soundWarningAdc: 28,
    soundAlertAdc: 40,
    motionWarningMs2: 1.2,
    motionAlertMs2: 2.1,
    normalIntervalMs: 3000,
    alertIntervalMs: 500,
    quietTimeRequiredMs: 5000
  },
  night: {
    label: 'Nocturn',
    hours: '> 23 h',
    soundWarningAdc: 20,
    soundAlertAdc: 30,
    motionWarningMs2: 0.9,
    motionAlertMs2: 1.6,
    normalIntervalMs: 2500,
    alertIntervalMs: 500,
    quietTimeRequiredMs: 8000
  }
};

function StatusBadge({ status }) {
  if (status === 'alert') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] font-semibold bg-red-50 text-red-700 border border-red-200 whitespace-nowrap">
        <span className="w-2 h-2 rounded-full bg-[#dc2626]" />
        Alerta
      </span>
    );
  }
  if (status === 'warning') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 whitespace-nowrap">
        <span className="w-2 h-2 rounded-full bg-[#d97706]" />
        Avís
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 whitespace-nowrap">
      <span className="w-2 h-2 rounded-full bg-[#059669]" />
      Calma
    </span>
  );
}

const SOUND_CLASSES = [
  {
    id: 'Veu',
    label: 'Veu',
    Icon: MessageSquare,
    desc: 'Converses i crits en grup a la terrassa',
    badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
    activeBtn: 'bg-[#1d4ed8] text-white border-[#1d4ed8]'
  },
  {
    id: 'Soroll de cadires',
    label: 'Soroll de cadires',
    Icon: Armchair,
    desc: 'Arrossegament i impactes de mobiliari (3D)',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    activeBtn: 'bg-[#d97706] text-white border-[#d97706]'
  },
  {
    id: 'Trànsit',
    label: 'Trànsit',
    Icon: Car,
    desc: 'Soroll rodat procedent de la via pública',
    badgeClass: 'bg-sky-50 text-sky-700 border-sky-200',
    activeBtn: 'bg-[#0891b2] text-white border-[#0891b2]'
  },
  {
    id: 'Música',
    label: 'Música',
    Icon: Music,
    desc: 'Fil musical o altaveus de l’establiment',
    badgeClass: 'bg-violet-50 text-violet-700 border-violet-200',
    activeBtn: 'bg-[#6d28d9] text-white border-[#6d28d9]'
  }
];

function SoundClassBadge({ soundClass, compact = false }) {
  const meta = SOUND_CLASSES.find((c) => c.id === soundClass) || SOUND_CLASSES[0];
  const IconComp = meta.Icon;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md border font-semibold whitespace-nowrap ${
        compact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-[12px]'
      } ${meta.badgeClass}`}
    >
      <IconComp className={compact ? 'w-3 h-3 shrink-0' : 'w-3.5 h-3.5 shrink-0'} />
      <span>{meta.label}</span>
    </span>
  );
}

export default function App() {
  const [state, setState] = useState(null);
  const [venueId, setVenueId] = useState('ven-001');
  const [sortBy, setSortBy] = useState('avgDba');
  const [soundFilter, setSoundFilter] = useState('all');
  const [classifying, setClassifying] = useState(false);
  const [form, setForm] = useState(null);
  const [thresholdScope, setThresholdScope] = useState('all'); // 'all' | venue.id
  const [lastHistoryEvent, setLastHistoryEvent] = useState(null);
  const [saved, setSaved] = useState(false);
  const [authModal, setAuthModal] = useState(null); // null | { type: 'save' } | { type: 'reset', venueId: string }
  const [authPassword, setAuthPassword] = useState('');
  const [authError, setAuthError] = useState('');
  const [activeTab, setActiveTab] = useState('overview'); // 'overview' | 'ranking' | 'history' | 'ordinance'

  const mapEl = useRef(null);
  const mapRef = useRef(null);
  const layerRef = useRef(null);

  useEffect(() => {
    fetch(`${BACKEND_URL}/api/state`)
      .then((r) => r.json())
      .then((d) => {
        setState(d);
        setForm((prev) => prev || d.thresholds);
      })
      .catch((e) => console.error('Error connectant amb el backend:', e));

    const s = io(BACKEND_URL);
    s.on('state:sync', (d) => {
      setState(d);
      setForm((prev) => prev || d.thresholds);
    });
    s.on('thresholds:updated', (t) => {
      if (!t.venueId) {
        setForm((prev) => ({ ...(prev || {}), ...t }));
      }
    });
    s.on('history:updated', setLastHistoryEvent);
    s.on('telemetry:update', (p) =>
      setState((prev) =>
        !prev
          ? prev
          : {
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
              edgeConnection: p.edgeConnection || prev.edgeConnection
            }
      )
    );
    s.on('city:heartbeat', (p) =>
      setState((prev) => (prev ? { ...prev, venues: p.venues, edgeConnection: p.edgeConnection } : prev))
    );
    s.on('alert:new', (a) =>
      setState((prev) => (prev ? { ...prev, alertsLog: [a, ...prev.alertsLog.slice(0, 49)] } : prev))
    );
    return () => s.disconnect();
  }, []);

  // Inicialització fiable del mapa quan tant state com form són llestos i la pestanya Observatori és activa
  const ready = Boolean(state && form);
  useEffect(() => {
    if (!ready || activeTab !== 'overview' || !mapEl.current || mapRef.current) return;

    const map = L.map(mapEl.current, {
      center: [41.4115, 2.0175],
      zoom: 15,
      scrollWheelZoom: false
    });

    const primaryUrl = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
    const fallbackUrl = 'https://tile.openstreetmap.de/{z}/{x}/{y}.png';
    let tileErrors = 0;
    let switchedFallback = false;

    const tileLayer = L.tileLayer(primaryUrl, {
      attribution: '&copy; OpenStreetMap · Molins de Rei',
      maxZoom: 19
    }).addTo(map);

    tileLayer.on('tileerror', () => {
      tileErrors += 1;
      if (!switchedFallback && tileErrors >= 3) {
        switchedFallback = true;
        tileLayer.setUrl(fallbackUrl);
      }
    });

    layerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    const refreshSize = () => {
      if (mapRef.current) {
        mapRef.current.invalidateSize({ animate: false });
      }
    };

    const t1 = setTimeout(refreshSize, 120);
    const t2 = setTimeout(refreshSize, 450);

    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(refreshSize);
      ro.observe(mapEl.current);
    }
    window.addEventListener('orientationchange', refreshSize);
    window.addEventListener('resize', refreshSize, { passive: true });

    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
      if (ro) ro.disconnect();
      window.removeEventListener('orientationchange', refreshSize);
      window.removeEventListener('resize', refreshSize);
      map.remove();
      mapRef.current = null;
      layerRef.current = null;
    };
  }, [ready, activeTab]);

  // Actualització capes de calor i marcadors del mapa
  useEffect(() => {
    if (!ready || activeTab !== 'overview' || !layerRef.current) return;
    const g = layerRef.current;
    g.clearLayers();

    state.venues.forEach((v) => {
      const s = v.summary || {};
      const isAlert = s.overallStatus === 'alert';
      const isWarn = s.overallStatus === 'warning';
      const col = isAlert ? '#dc2626' : isWarn ? '#d97706' : '#059669';

      const r = 22 + Math.max(0, (s.maxDba - 45) * 0.7);
      L.circle([v.lat, v.lng], {
        radius: r,
        stroke: false,
        fillColor: col,
        fillOpacity: isAlert ? 0.22 : isWarn ? 0.16 : 0.11
      }).addTo(g);

      L.circle([v.lat, v.lng], {
        radius: r * 0.5,
        stroke: false,
        fillColor: col,
        fillOpacity: isAlert ? 0.34 : isWarn ? 0.26 : 0.18
      }).addTo(g);

      const isSel = v.id === venueId;
      const showPill = isSel || v.isPoCVenue;
      const html = showPill
        ? `
        <div style="transform:translate(-50%,-50%);display:flex;flex-direction:column;align-items:center;cursor:pointer;">
          ${
            v.isPoCVenue
              ? `<span style="font-size:10px;font-weight:700;background:#1d4ed8;color:#ffffff;padding:1px 6px;border-radius:4px;margin-bottom:2px;box-shadow:0 2px 6px rgba(15,23,42,0.22);white-space:nowrap;">${v.name} (PoC)</span>`
              : `<span style="font-size:10px;font-weight:600;background:#0f172a;color:#ffffff;padding:1px 6px;border-radius:4px;margin-bottom:2px;box-shadow:0 2px 6px rgba(15,23,42,0.18);white-space:nowrap;">${v.name}</span>`
          }
          <div style="
            background: #ffffff;
            color: #0f172a;
            border: 2.5px solid ${col};
            border-radius: 999px;
            padding: 3px 9px;
            font-size: 12px;
            font-weight: 700;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
            box-shadow: 0 3px 10px rgba(15,23,42,0.18);
            display: flex;
            align-items: center;
            gap: 4px;
          ">
            <span style="width:6px;height:6px;border-radius:50%;background:${col};"></span>
            <span>${Math.round(s.avgDba)} dBA</span>
          </div>
        </div>
      `
        : `
        <div style="
          transform:translate(-50%,-50%);
          width:${isAlert ? '15px' : '12px'};
          height:${isAlert ? '15px' : '12px'};
          border-radius:50%;
          background:${col};
          border:2px solid #ffffff;
          box-shadow:0 1px 5px rgba(15,23,42,0.35);
          cursor:pointer;
        "></div>
      `;

      const tipEl = document.createElement('span');
      tipEl.textContent = `${v.name} · ${Math.round(s.avgDba)} dBA · ${v.address}`;

      L.marker([v.lat, v.lng], {
        icon: L.divIcon({ html, className: '', iconSize: [0, 0] }),
        zIndexOffset: isSel ? 900 : v.isPoCVenue ? 700 : isAlert ? 300 : 100
      })
        .addTo(g)
        .bindTooltip(tipEl, { direction: 'top', offset: [0, showPill ? -18 : -8] })
        .on('click', () => setVenueId(v.id));
    });
  }, [ready, state, venueId, activeTab]);

  if (!state || !form) {
    return (
      <div className="min-h-screen bg-[#f6f7f9] flex items-center justify-center p-6">
        <div className="soft-card p-8 flex flex-col items-center gap-3 text-center max-w-sm">
          <img
            src={`${import.meta.env.BASE_URL}logo-qv.png`}
            alt="QuietVenue Logo"
            className="w-12 h-12 object-contain"
          />
          <h2 className="text-lg font-bold text-[#0f172a]">Observatori municipal</h2>
          <p className="text-sm text-[#64748b]">Carregant dades acústiques de Molins de Rei...</p>
        </div>
      </div>
    );
  }

  const venues = state.venues;
  const selected = venues.find((v) => v.id === venueId) || venues[0];
  const sv = selected.summary || {};
  const ranked = [...venues].sort((a, b) => (b.summary?.[sortBy] || 0) - (a.summary?.[sortBy] || 0));
  const filteredRanked =
    soundFilter === 'all'
      ? ranked
      : ranked.filter((v) => (v.summary?.aiSoundClass || 'Veu') === soundFilter);
  const cityAvg = (venues.reduce((a, v) => a + (v.summary?.avgDba || 0), 0) / venues.length).toFixed(1);
  const inAlert = venues.filter((v) => v.summary?.overallStatus === 'alert').length;
  const totalAlerts = venues.reduce((a, v) => a + (v.summary?.alertsToday || 0), 0);
  const totalDrag = venues.reduce((a, v) => a + (v.summary?.dragEventsToday || 0), 0);
  const pocVenue = venues.find((v) => v.isPoCVenue) || venues[0];

  const classifyVenueSound = async (targetVenueId, aiSoundClass, auto = false) => {
    setClassifying(true);
    try {
      await fetch(`${BACKEND_URL}/api/venues/${targetVenueId}/classify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(auto ? { auto: true } : { aiSoundClass })
      });
    } finally {
      setClassifying(false);
    }
  };

  const renderSoundClassificationPanel = () => {
    const selectedSoundClass = sv.aiSoundClass || 'Veu';
    return (
      <div className="soft-card p-6 flex flex-col justify-between space-y-5 h-full">
        <div className="space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-[15px] font-bold text-[#0f172a] flex items-center gap-2">
                <Cpu className="w-4 h-4 text-[#1d4ed8]" />
                <span>Classificació de sons (Model IA)</span>
              </h3>
              <p className="text-[13px] text-[#64748b] mt-0.5">
                IA multimodal (sensor de soroll + acceleròmetre 3D) · Precisió 75%
              </p>
            </div>
            {soundFilter !== 'all' && (
              <button
                type="button"
                onClick={() => setSoundFilter('all')}
                className="soft-pill px-2.5 py-1 text-[12px] font-semibold text-[#1d4ed8] cursor-pointer flex items-center gap-1"
              >
                <Filter className="w-3 h-3" />
                <span>Veure tots</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {SOUND_CLASSES.map((cls) => {
              const barCount = venues.filter(
                (v) => (v.summary?.aiSoundClass || 'Veu') === cls.id
              ).length;
              const sensorCount = venues.reduce(
                (acc, v) => acc + (v.summary?.soundClassCounts?.[cls.id] || 0),
                0
              );
              const isFiltered = soundFilter === cls.id;
              return (
                <button
                  key={cls.id}
                  type="button"
                  onClick={() => setSoundFilter(isFiltered ? 'all' : cls.id)}
                  className={`p-3 rounded-lg border text-left transition-colors duration-150 cursor-pointer ${
                    isFiltered
                      ? 'bg-[#eff6ff] border-[#1d4ed8]'
                      : 'bg-[#f6f7f9] border-[#e2e6ee] hover:bg-white'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <SoundClassBadge soundClass={cls.id} compact />
                    <span className="text-[12px] font-bold text-[#0f172a] tabular-nums whitespace-nowrap shrink-0">
                      {barCount} {barCount === 1 ? 'bar' : 'bars'}
                    </span>
                  </div>
                  <p className="text-[12px] text-[#475569] mt-1.5 leading-snug">{cls.desc}</p>
                  <span className="text-[11px] text-[#64748b] block mt-1 tabular-nums">
                    {sensorCount} sensors detectant
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="pt-4 border-t border-[#e2e6ee] space-y-2.5">
          <div className="flex items-center justify-between gap-2 text-[13px]">
            <span className="font-semibold text-[#0f172a] truncate">
              Classificar so a: <span className="text-[#1d4ed8]">{selected.name}</span>
            </span>
            {sv.manualSoundClass && (
              <button
                type="button"
                disabled={classifying}
                onClick={() => classifyVenueSound(selected.id, null, true)}
                className="text-[12px] font-semibold text-[#1d4ed8] hover:underline shrink-0 cursor-pointer"
              >
                Tornar a Auto IA
              </button>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2">
            {SOUND_CLASSES.map((cls) => {
              const active = selectedSoundClass === cls.id;
              const IconComp = cls.Icon;
              return (
                <button
                  key={cls.id}
                  type="button"
                  disabled={classifying}
                  onClick={() => classifyVenueSound(selected.id, cls.id)}
                  className={`px-3 py-2 rounded-lg border text-[12px] font-semibold flex items-center justify-center gap-1.5 transition-colors duration-150 cursor-pointer ${
                    active
                      ? cls.activeBtn
                      : 'bg-white border-[#e2e6ee] text-[#475569] hover:bg-[#f1f3f7]'
                  }`}
                >
                  <IconComp className="w-3.5 h-3.5 shrink-0" />
                  <span>{cls.label}</span>
                </button>
              );
            })}
          </div>

          <p className="text-[12px] text-[#64748b] tabular-nums">
            Etiqueta vigent: <strong className="text-[#0f172a]">{selectedSoundClass}</strong> ({sv.aiConfidence || 94}% confiança)
            {sv.manualSoundClass ? ' · Classificat manualment' : ' · Classificació automàtica IA'}
          </p>
        </div>
      </div>
    );
  };

  const setParam = (k) => (val) => setForm((f) => ({ ...f, [k]: val, schedulePreset: 'custom' }));
  const applyPreset = (key) => setForm((f) => ({ ...f, ...PRESETS[key], schedulePreset: key }));

  const scopedVenue = thresholdScope === 'all' ? null : venues.find((v) => v.id === thresholdScope) || null;

  const handleScopeChange = (newScope) => {
    setThresholdScope(newScope);
    if (newScope === 'all') {
      setForm({ ...state.thresholds });
    } else {
      const target = venues.find((v) => v.id === newScope);
      setForm({ ...state.thresholds, ...(target?.customThresholds || {}) });
    }
  };

  const executeResetIndividualToGlobal = async (targetVenueId) => {
    const res = await fetch(`${BACKEND_URL}/api/venues/${targetVenueId}/thresholds`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resetToGlobal: true })
    });
    if (res.ok) {
      setForm({ ...state.thresholds });
      setSaved('restored');
      setTimeout(() => setSaved(false), 5000);
    }
  };

  const executeSaveThresholds = async () => {
    const payload = {
      soundWarningAdc: Number(form.soundWarningAdc),
      soundAlertAdc: Number(form.soundAlertAdc),
      motionWarningMs2: Number(form.motionWarningMs2),
      motionAlertMs2: Number(form.motionAlertMs2),
      normalIntervalMs: Number(form.normalIntervalMs),
      alertIntervalMs: Number(form.alertIntervalMs),
      quietTimeRequiredMs: Number(form.quietTimeRequiredMs),
      schedulePreset: form.schedulePreset,
      updatedBy: thresholdScope === 'all'
        ? 'Àrea de Medi Ambient — Ajuntament de Molins de Rei (Global)'
        : `Àrea de Medi Ambient — Configuració Individual (${scopedVenue?.name || thresholdScope})`
    };

    const endpoint = thresholdScope === 'all'
      ? `${BACKEND_URL}/api/thresholds`
      : `${BACKEND_URL}/api/venues/${thresholdScope}/thresholds`;

    const res = await fetch(endpoint, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      setSaved(thresholdScope === 'all' ? 'global' : 'individual');
      setTimeout(() => setSaved(false), 5000);
    }
  };

  const closeAuthModal = () => {
    setAuthModal(null);
    setAuthPassword('');
    setAuthError('');
  };

  const resetIndividualToGlobal = (targetVenueId) => {
    setAuthPassword('');
    setAuthError('');
    setAuthModal({ type: 'reset', venueId: targetVenueId });
  };

  const saveThresholds = (e) => {
    e.preventDefault();
    setAuthPassword('');
    setAuthError('');
    setAuthModal({ type: 'save' });
  };

  const handleConfirmAuth = async (e) => {
    e.preventDefault();
    if (authPassword !== THRESHOLDS_PASSWORD) {
      setAuthError('Contrasenya incorrecta. Torna-ho a provar.');
      return;
    }
    const action = authModal;
    closeAuthModal();
    if (action?.type === 'reset' && action.venueId) {
      await executeResetIndividualToGlobal(action.venueId);
    } else if (action?.type === 'save') {
      await executeSaveThresholds();
    }
  };

  const focusVenue = (v) => {
    setVenueId(v.id);
    if (activeTab === 'overview' && mapRef.current) {
      mapRef.current.flyTo([v.lat, v.lng], 17, { duration: 0.7 });
    }
  };

  const renderOrdinanceForm = (showTemporalFields = false) => (
    <div className="soft-card p-6 sm:p-7">
      <form onSubmit={saveThresholds} className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[#e2e6ee]">
          <div>
            <h3 className="text-lg font-bold text-[#0f172a] flex items-center gap-2">
              <Sliders className="w-4 h-4 text-[#1d4ed8]" />
              <span>Configuració remota dels límits d&apos;avís i mode alerta</span>
            </h3>
            <p className="text-[13px] text-[#64748b] mt-0.5">
              {thresholdScope === 'all'
                ? 'S’aplica per defecte a tots els establiments i dispositius en temps real.'
                : `Configuració individual per a ${scopedVenue?.name || 'bar seleccionat'}.`}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5 bg-[#f6f7f9] border border-[#e2e6ee] rounded-lg px-3 py-1.5">
              <span className="text-[12px] font-semibold text-[#64748b]">Aplicar a:</span>
              <select
                value={thresholdScope}
                onChange={(e) => handleScopeChange(e.target.value)}
                className="bg-transparent text-[13px] font-semibold text-[#0f172a] focus:outline-none cursor-pointer max-w-[200px]"
              >
                <option value="all">Tots els bars (Global)</option>
                {venues.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.customThresholds ? '[Propi] ' : ''}{v.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="inline-flex items-center rounded-lg border border-[#e2e6ee] bg-[#f1f3f7] p-0.5">
              {Object.entries(PRESETS).map(([k, p]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => applyPreset(k)}
                  className={`px-3 py-1.5 rounded-md text-[12px] font-semibold transition-colors duration-150 cursor-pointer ${
                    form.schedulePreset === k ? 'bg-[#1d4ed8] text-white' : 'text-[#475569] hover:text-[#0f172a]'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {saved && (
          <div className="p-3.5 rounded-lg bg-emerald-50 border border-emerald-200 text-[13px] font-semibold text-emerald-800 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-[#059669] shrink-0" />
            <span>
              {saved === 'individual'
                ? `Límits personalitzats desats per a ${scopedVenue?.name} amb èxit.`
                : saved === 'restored'
                ? `${scopedVenue?.name} ha tornat a utilitzar els límits globals de la ciutat.`
                : 'Límits municipals desats i propagats a tots els bars i al node PoC.'}
            </span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 tabular-nums">
          <div className="p-4 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee]">
            <div className="flex justify-between items-baseline text-[13px] font-semibold mb-2">
              <span className="text-[#475569]">Avís acústic</span>
              <span className="text-[#1d4ed8]">
                {form.soundWarningAdc} ADC ({adcToDba(form.soundWarningAdc)} dBA)
              </span>
            </div>
            <input
              type="range"
              min={10}
              max={400}
              value={form.soundWarningAdc}
              onChange={(e) => setParam('soundWarningAdc')(Number(e.target.value))}
              className="soft-range w-full"
            />
            <span className="text-[12px] text-[#64748b] mt-1.5 block">Mode Warning (10–400 ADC)</span>
          </div>

          <div className="p-4 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee]">
            <div className="flex justify-between items-baseline text-[13px] font-semibold mb-2">
              <span className="text-[#475569]">Alerta acústica</span>
              <span className="text-[#dc2626]">
                {form.soundAlertAdc} ADC ({adcToDba(form.soundAlertAdc)} dBA)
              </span>
            </div>
            <input
              type="range"
              min={15}
              max={400}
              value={form.soundAlertAdc}
              onChange={(e) => setParam('soundAlertAdc')(Number(e.target.value))}
              className="soft-range w-full"
            />
            <span className="text-[12px] text-[#64748b] mt-1.5 block">
              Rang fins a 400 ADC (PoC: 40 ADC)
            </span>
          </div>

          <div className="p-4 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee]">
            <div className="flex justify-between items-baseline text-[13px] font-semibold mb-2">
              <span className="text-[#475569]">Avís vibració</span>
              <span className="text-[#4f46e5]">
                {Number(form.motionWarningMs2).toFixed(1)} m/s²
              </span>
            </div>
            <input
              type="range"
              min={0.2}
              max={15.0}
              step={0.1}
              value={form.motionWarningMs2}
              onChange={(e) => setParam('motionWarningMs2')(Number(e.target.value))}
              className="soft-range w-full"
            />
            <span className="text-[12px] text-[#64748b] mt-1.5 block">Vibració suau (0.2–15.0 m/s²)</span>
          </div>

          <div className="p-4 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee]">
            <div className="flex justify-between items-baseline text-[13px] font-semibold mb-2">
              <span className="text-[#475569]">Alerta arrossegament</span>
              <span className="text-[#dc2626]">
                {Number(form.motionAlertMs2).toFixed(1)} m/s²
              </span>
            </div>
            <input
              type="range"
              min={0.4}
              max={15.0}
              step={0.1}
              value={form.motionAlertMs2}
              onChange={(e) => setParam('motionAlertMs2')(Number(e.target.value))}
              className="soft-range w-full"
            />
            <span className="text-[12px] text-[#64748b] mt-1.5 block">
              Rang fins a 15.0 m/s² (PoC: 2.10)
            </span>
          </div>
        </div>

        {showTemporalFields && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-1 tabular-nums">
            <div className="p-4 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee]">
              <label className="text-[13px] font-semibold text-[#475569] block mb-1.5">
                Interval normal (ms)
              </label>
              <input
                type="number"
                step={500}
                min={1000}
                max={30000}
                value={form.normalIntervalMs}
                onChange={(e) => setParam('normalIntervalMs')(Number(e.target.value))}
                className="w-full bg-white border border-[#e2e6ee] rounded-lg px-3 py-2 text-sm font-semibold text-[#0f172a] focus:outline-none focus:border-[#1d4ed8]"
              />
              <span className="text-[12px] text-[#64748b] mt-1 block">Defecte Zephyr: 3000 ms</span>
            </div>

            <div className="p-4 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee]">
              <label className="text-[13px] font-semibold text-[#475569] block mb-1.5">
                Interval en alerta (ms)
              </label>
              <input
                type="number"
                step={100}
                min={200}
                max={5000}
                value={form.alertIntervalMs}
                onChange={(e) => setParam('alertIntervalMs')(Number(e.target.value))}
                className="w-full bg-white border border-[#e2e6ee] rounded-lg px-3 py-2 text-sm font-semibold text-[#dc2626] focus:outline-none focus:border-[#1d4ed8]"
              />
              <span className="text-[12px] text-[#64748b] mt-1 block">Defecte Zephyr: 500 ms</span>
            </div>

            <div className="p-4 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee]">
              <label className="text-[13px] font-semibold text-[#475569] block mb-1.5">
                Temps calma retorn (ms)
              </label>
              <input
                type="number"
                step={1000}
                min={2000}
                max={30000}
                value={form.quietTimeRequiredMs}
                onChange={(e) => setParam('quietTimeRequiredMs')(Number(e.target.value))}
                className="w-full bg-white border border-[#e2e6ee] rounded-lg px-3 py-2 text-sm font-semibold text-[#059669] focus:outline-none focus:border-[#1d4ed8]"
              />
              <span className="text-[12px] text-[#64748b] mt-1 block">Defecte Zephyr: 5000 ms</span>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => applyPreset('evening')}
              className="soft-pill px-3.5 py-2 text-[13px] font-medium flex items-center gap-1.5 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Restaurar límits PoC</span>
            </button>

            {scopedVenue && scopedVenue.customThresholds && (
              <button
                type="button"
                onClick={() => resetIndividualToGlobal(scopedVenue.id)}
                className="soft-pill px-3.5 py-2 text-[13px] font-semibold text-[#1d4ed8] cursor-pointer"
              >
                Restaurar bar a Global
              </button>
            )}
          </div>

          <button
            type="submit"
            className="btn-periwinkle px-5 py-2.5 text-[13px] font-semibold flex items-center gap-2 cursor-pointer"
          >
            <Save className="w-4 h-4" />
            <span>
              {thresholdScope === 'all'
                ? 'Aplicar i propagar a tots els bars'
                : `Desar límit individual (${scopedVenue?.name?.split(' ')[0] || 'Bar'})`}
            </span>
          </button>
        </div>
      </form>
    </div>
  );

  return (
    <div className="min-h-screen p-4 sm:p-6 lg:p-8 flex flex-col justify-between max-w-[1600px] mx-auto">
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
                <h1 className="text-base font-bold text-[#0f172a]">Molins de Rei</h1>
                <p className="text-[12px] text-[#64748b]">Observatori acústic</p>
              </div>
            </a>

            <nav className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-1 gap-1.5">
              <button
                onClick={() => setActiveTab('overview')}
                className={`w-full flex items-center gap-2.5 px-3.5 py-2.5 text-[13px] font-semibold cursor-pointer ${
                  activeTab === 'overview' ? 'btn-periwinkle' : 'text-[#475569] hover:bg-[#f1f3f7] rounded-lg transition-colors duration-150'
                }`}
              >
                <LayoutDashboard className="w-4 h-4 shrink-0" />
                <span>Observatori</span>
              </button>

              <button
                onClick={() => setActiveTab('ranking')}
                className={`w-full flex items-center gap-2.5 px-3.5 py-2.5 text-[13px] font-semibold cursor-pointer ${
                  activeTab === 'ranking' ? 'btn-periwinkle' : 'text-[#475569] hover:bg-[#f1f3f7] rounded-lg transition-colors duration-150'
                }`}
              >
                <Trophy className="w-4 h-4 shrink-0" />
                <span>Rànquing bars</span>
              </button>

              <button
                onClick={() => setActiveTab('history')}
                className={`w-full flex items-center gap-2.5 px-3.5 py-2.5 text-[13px] font-semibold cursor-pointer ${
                  activeTab === 'history' ? 'btn-periwinkle' : 'text-[#475569] hover:bg-[#f1f3f7] rounded-lg transition-colors duration-150'
                }`}
              >
                <History className="w-4 h-4 shrink-0" />
                <span>Històric</span>
              </button>

              <button
                onClick={() => setActiveTab('ordinance')}
                className={`w-full flex items-center gap-2.5 px-3.5 py-2.5 text-[13px] font-semibold cursor-pointer ${
                  activeTab === 'ordinance' ? 'btn-periwinkle' : 'text-[#475569] hover:bg-[#f1f3f7] rounded-lg transition-colors duration-150'
                }`}
              >
                <Sliders className="w-4 h-4 shrink-0" />
                <span className="truncate">Límits i ordenança</span>
              </button>
            </nav>
          </div>

          <div className="space-y-3 pt-4 border-t border-[#e2e6ee]">
            <div className="p-3 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee] text-[12px] tabular-nums">
              <div className="flex items-center gap-1.5 text-[#0f172a] font-semibold mb-0.5">
                <ShieldCheck className="w-3.5 h-3.5 text-[#1d4ed8]" />
                <span>Ordenança activa</span>
              </div>
              <p className="text-[#64748b]">
                Alerta: {state.thresholds.soundAlertAdc} ADC · {state.thresholds.motionAlertMs2} m/s²
              </p>
            </div>

            <a
              href={BAR_URL}
              className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-[13px] font-semibold text-[#0f172a] bg-white border border-[#e2e6ee] hover:bg-[#f1f3f7] transition-colors duration-150"
            >
              <span>Panell del bar PoC</span>
              <ExternalLink className="w-3.5 h-3.5 text-[#64748b]" />
            </a>
          </div>
        </aside>

        {/* MAIN */}
        <main className="space-y-6 min-w-0">
          <header className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-2xl font-bold text-[#0f172a] tracking-tight">
                {activeTab === 'overview' && 'Observatori acústic municipal'}
                {activeTab === 'ranking' && 'Rànquing i inspecció de terrasses'}
                {activeTab === 'history' && 'Històric 14 dies per bar · Sensors reals'}
                {activeTab === 'ordinance' && 'Límits i ordenança municipal'}
              </h2>
              <p className="text-[13px] text-[#64748b] mt-0.5 tabular-nums">
                Molins de Rei · {venues.length} terrasses monitoritzades en directe
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 tabular-nums">
              <div className="bg-white border border-[#e2e6ee] px-3 py-1.5 rounded-lg flex items-center gap-2 text-[13px] font-medium text-[#475569]">
                <Volume2 className="w-3.5 h-3.5 text-[#0891b2]" />
                <span>
                  Mitjana ciutat: <strong className="text-[#0f172a]">{cityAvg} dBA</strong>
                </span>
              </div>

              <div
                className={`px-3 py-1.5 rounded-lg text-[13px] font-semibold flex items-center gap-1.5 border ${
                  inAlert > 0
                    ? 'bg-red-50 text-red-700 border-red-200'
                    : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                }`}
              >
                <span className={`w-2 h-2 rounded-full ${inAlert > 0 ? 'bg-[#dc2626]' : 'bg-[#059669]'}`} />
                <span>{inAlert > 0 ? `${inAlert} en alerta` : 'Totes en límits'}</span>
              </div>

              {activeTab === 'overview' && (
                <button
                  onClick={() => focusVenue(pocVenue)}
                  className="btn-mint px-3.5 py-2 text-[13px] font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  <MapPin className="w-4 h-4" />
                  <span>Centrar al Bar PoC</span>
                </button>
              )}
            </div>
          </header>

          {/* VISTA 1: OBSERVATORI */}
          {activeTab === 'overview' && (
            <>
              {/* Barra mètrica de ciutat + Mapa geogràfic */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                <div className={`lg:col-span-5 soft-card p-6 sm:p-7 flex flex-col justify-between min-h-[340px] border-l-4 ${inAlert > 0 ? 'border-l-[#dc2626]' : 'border-l-[#059669]'}`}>
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-[#1d4ed8]">
                        Governança acústica municipal
                      </span>
                      <span className="text-[13px] text-[#64748b] tabular-nums">
                        Avui: <strong className="text-[#0f172a]">{totalAlerts} incidències</strong>
                      </span>
                    </div>

                    <div className="mt-5 flex flex-wrap items-baseline gap-3 tabular-nums">
                      <span className="font-display text-5xl sm:text-6xl font-bold text-[#0f172a] tracking-tight leading-none">
                        {cityAvg}
                      </span>
                      <span className="text-xl font-semibold text-[#64748b]">dBA</span>
                      <span className={`ml-auto px-2.5 py-1 rounded-md text-[12px] font-semibold border ${
                        inAlert === 0
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : 'bg-red-50 text-red-700 border-red-200'
                      }`}>
                        {inAlert === 0 ? '100% convivència' : `${inAlert} terrasses en alerta`}
                      </span>
                    </div>

                    <p className="text-[14px] text-[#475569] mt-3 leading-relaxed">
                      {inAlert === 0
                        ? 'Totes les terrasses estan operant dins dels límits de soroll acordats.'
                        : 'S’han detectat excessos de decibels o vibracions per arrossegament de mobiliari.'}
                    </p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-[#e2e6ee] border border-[#e2e6ee] rounded-lg bg-[#f6f7f9] mt-6 tabular-nums">
                    <div className="p-3">
                      <span className="text-[#64748b] block text-[12px] font-medium">
                        Terrasses
                      </span>
                      <span className="font-display text-base font-bold text-[#0f172a] mt-0.5 block">
                        {venues.length} locals
                      </span>
                    </div>
                    <div className="p-3">
                      <span className="text-[#64748b] block text-[12px] font-medium">
                        Arrossegaments
                      </span>
                      <span className="font-display text-base font-bold text-[#4f46e5] mt-0.5 block">
                        {totalDrag} mob.
                      </span>
                    </div>
                    <div className="p-3 min-w-0">
                      <span className="text-[#64748b] block text-[12px] font-medium truncate" title={pocVenue?.name || 'PoC'}>
                        {pocVenue?.name || 'Bar PoC'} (PoC)
                      </span>
                      <span className="font-display text-base font-bold text-[#0891b2] mt-0.5 block">
                        {pocVenue?.summary?.avgDba || 60} dBA
                      </span>
                    </div>
                  </div>
                </div>

                {/* MAPA INTERACTIU MOLINS DE REI */}
                <div className="lg:col-span-7 soft-card p-5 sm:p-6 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-[15px] font-bold text-[#0f172a]">
                        Mapa acústic de Molins de Rei
                      </h3>
                      <p className="text-[13px] text-[#64748b]">
                        Capa geolocalitzada en temps real de les {venues.length} terrasses actives
                      </p>
                    </div>

                    <div className="flex items-center gap-3 text-[12px] font-medium text-[#475569]">
                      <span className="flex items-center gap-1.5">
                        <span className="w-2.5 h-2.5 rounded-full bg-[#059669]" /> Calma
                      </span>
                      <span className="flex items-center gap-1.5">
                        <span className="w-2.5 h-2.5 rounded-full bg-[#d97706]" /> Avís
                      </span>
                      <span className="flex items-center gap-1.5">
                        <span className="w-2.5 h-2.5 rounded-full bg-[#dc2626]" /> Alerta
                      </span>
                    </div>
                  </div>

                  <div
                    ref={mapEl}
                    className="h-[340px] sm:h-[420px] min-h-[320px] w-full rounded-xl overflow-hidden border border-[#e2e6ee] relative z-0"
                  />
                </div>
              </div>

              {/* LLISTA DE BARS + CLASSIFICACIÓ IA */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                <div className="lg:col-span-7 soft-card p-6 flex flex-col justify-between">
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                      <div>
                        <h3 className="text-[15px] font-bold text-[#0f172a] flex items-center gap-2">
                          <Trophy className="w-4 h-4 text-[#d97706]" />
                          <span>Llista de bars, soroll i tipus de so (IA)</span>
                        </h3>
                        <p className="text-[13px] text-[#64748b] mt-0.5">
                          {soundFilter === 'all'
                            ? 'Mostrant tots els establiments amb el soroll actual i la font classificada'
                            : `Filtrat per classificació IA: "${soundFilter}"`}
                        </p>
                      </div>
                      <select
                        value={sortBy}
                        onChange={(e) => setSortBy(e.target.value)}
                        className="text-[13px] bg-white text-[#0f172a] border border-[#e2e6ee] rounded-lg px-2.5 py-1.5 font-medium focus:outline-none focus:border-[#1d4ed8]"
                      >
                        <option value="avgDba">Soroll actual (dBA)</option>
                        <option value="alertsToday">Alertes avui</option>
                        <option value="dragEventsToday">Arrossegaments</option>
                      </select>
                    </div>

                    <div className="space-y-2 max-h-[480px] overflow-y-auto pr-1">
                      {filteredRanked.length === 0 ? (
                        <div className="p-6 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee] text-center space-y-2">
                          <p className="text-[13px] font-medium text-[#475569]">
                            Cap establiment classificat com a &quot;{soundFilter}&quot; en aquest moment.
                          </p>
                          <button
                            type="button"
                            onClick={() => setSoundFilter('all')}
                            className="soft-pill px-3 py-1.5 text-[12px] font-semibold text-[#1d4ed8] cursor-pointer"
                          >
                            Mostrar tots els bars
                          </button>
                        </div>
                      ) : (
                        filteredRanked.map((v, idx) => {
                          const isSel = v.id === venueId;
                          const s = v.summary || {};
                          const noiseLabel =
                            sortBy === 'avgDba'
                              ? `${s.avgDba} dBA`
                              : sortBy === 'alertsToday'
                              ? `${s.alertsToday} alertes (${s.avgDba} dBA)`
                              : `${s.dragEventsToday} mob. (${s.avgDba} dBA)`;

                          const dotBg =
                            s.overallStatus === 'alert'
                              ? 'bg-[#dc2626]'
                              : s.overallStatus === 'warning'
                              ? 'bg-[#d97706]'
                              : 'bg-[#059669]';

                          return (
                            <div
                              key={v.id}
                              onClick={() => focusVenue(v)}
                              className={`flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-lg cursor-pointer transition-colors duration-150 border ${
                                isSel
                                  ? 'bg-[#eff6ff] border-[#1d4ed8]'
                                  : 'bg-[#f6f7f9] hover:bg-white border-[#e2e6ee]'
                              }`}
                            >
                              <div className="flex items-center gap-3 min-w-0">
                                <div className="flex items-center gap-2 shrink-0 tabular-nums">
                                  <span className={`w-2 h-2 rounded-full ${dotBg}`} />
                                  <span className="text-[12px] font-bold text-[#64748b] w-6">
                                    #{idx + 1}
                                  </span>
                                </div>
                                <div className="min-w-0">
                                  <h4 className="text-[13px] font-semibold text-[#0f172a] truncate flex items-center gap-1.5">
                                    <span className="truncate">{v.name}</span>
                                    {v.isPoCVenue && (
                                      <span className="text-[10px] font-bold bg-[#1d4ed8] text-white px-1.5 py-0.5 rounded shrink-0">
                                        PoC
                                      </span>
                                    )}
                                  </h4>
                                  <p className="text-[12px] text-[#64748b] truncate">{v.address}</p>
                                </div>
                              </div>

                              <div className="flex items-center gap-2.5 shrink-0 ml-auto tabular-nums">
                                <SoundClassBadge soundClass={s.aiSoundClass || 'Veu'} compact />
                                <div className="text-right min-w-[74px]">
                                  <span className="text-[13px] font-bold text-[#0f172a] block leading-tight">
                                    {noiseLabel}
                                  </span>
                                  <span className="text-[11px] text-[#64748b]">
                                    {s.avgAdc} ADC
                                  </span>
                                </div>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>

                  <div className="pt-4 mt-4 border-t border-[#e2e6ee] flex items-center justify-between text-[13px] text-[#475569]">
                    <button
                      type="button"
                      onClick={() => setActiveTab('ranking')}
                      className="text-[#1d4ed8] font-semibold hover:underline cursor-pointer"
                    >
                      Obrir inspecció detallada ({venues.length} bars) &rarr;
                    </button>
                    <span className="text-[#059669] font-semibold tabular-nums">{sv.complianceScore}% compliment</span>
                  </div>
                </div>

                <div className="lg:col-span-5">{renderSoundClassificationPanel()}</div>
              </div>

              {renderOrdinanceForm(false)}
            </>
          )}

          {/* VISTA 2: RÀNQUING COMPLET */}
          {activeTab === 'ranking' && (
            <>
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                <div className="lg:col-span-7 soft-card p-6 space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-lg font-bold text-[#0f172a] flex items-center gap-2">
                        <Trophy className="w-4 h-4 text-[#d97706]" />
                        <span>Rànquing complet d&apos;establiments</span>
                      </h3>
                      <p className="text-[13px] text-[#64748b]">
                        Clica qualsevol bar per inspeccionar-ne les taules i sensors en temps real
                      </p>
                    </div>

                    <select
                      value={sortBy}
                      onChange={(e) => setSortBy(e.target.value)}
                      className="text-[13px] bg-white text-[#0f172a] border border-[#e2e6ee] rounded-lg px-3 py-1.5 font-medium focus:outline-none focus:border-[#1d4ed8]"
                    >
                      <option value="avgDba">Ordenar: Soroll actual (dBA)</option>
                      <option value="alertsToday">Ordenar: Alertes avui</option>
                      <option value="dragEventsToday">Ordenar: Arrossegaments</option>
                    </select>
                  </div>

                  <div className="space-y-3 max-h-[760px] overflow-y-auto pr-1">
                    {filteredRanked.length === 0 ? (
                      <div className="p-6 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee] text-center space-y-2">
                        <p className="text-[13px] font-medium text-[#475569]">
                          Cap establiment classificat com a &quot;{soundFilter}&quot; en aquest moment.
                        </p>
                        <button
                          type="button"
                          onClick={() => setSoundFilter('all')}
                          className="soft-pill px-3 py-1.5 text-[12px] font-semibold text-[#1d4ed8] cursor-pointer"
                        >
                          Mostrar tots els bars
                        </button>
                      </div>
                    ) : (
                      filteredRanked.map((v, idx) => {
                        const s = v.summary || {};
                        const isSel = v.id === venueId;
                        return (
                          <div
                            key={v.id}
                            onClick={() => setVenueId(v.id)}
                            className={`p-4 rounded-lg cursor-pointer transition-colors duration-150 border ${
                              isSel
                                ? 'bg-[#eff6ff] border-[#1d4ed8]'
                                : 'bg-[#f6f7f9] border-[#e2e6ee] hover:bg-white'
                            }`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              <div className="flex items-center gap-3 min-w-0">
                                <span className="w-8 h-8 rounded-lg bg-white border border-[#e2e6ee] text-[12px] font-bold text-[#0f172a] flex items-center justify-center shrink-0 tabular-nums">
                                  #{idx + 1}
                                </span>
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <h4 className="text-[14px] font-bold text-[#0f172a] truncate">{v.name}</h4>
                                    {v.isPoCVenue && (
                                      <span className="text-[10px] font-bold bg-[#1d4ed8] text-white px-1.5 py-0.5 rounded">
                                        PoC Real
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-[12px] text-[#64748b] truncate">
                                    {v.address} · {v.district}
                                  </p>
                                </div>
                              </div>

                              <div className="flex items-center gap-2">
                                <SoundClassBadge soundClass={s.aiSoundClass || 'Veu'} />
                                <StatusBadge status={s.overallStatus} />
                              </div>
                            </div>

                            <div className="grid grid-cols-2 sm:grid-cols-6 gap-3 mt-3.5 pt-3 border-t border-[#e2e6ee] text-[12px] tabular-nums">
                              <div>
                                <span className="text-[#64748b] block">Mitjana</span>
                                <strong className="text-[#0f172a]">{s.avgDba} dBA</strong>
                                <span className="text-[#64748b] ml-1">({s.avgAdc}a)</span>
                              </div>
                              <div>
                                <span className="text-[#64748b] block">Tipus de so (IA)</span>
                                <strong className="text-[#1d4ed8]">{s.aiSoundClass || 'Veu'}</strong>
                              </div>
                              <div>
                                <span className="text-[#64748b] block">Pic màxim</span>
                                <strong className="text-[#0f172a]">{s.maxDba} dBA</strong>
                                <span className="text-[#64748b] ml-1">({s.maxAdc}a)</span>
                              </div>
                              <div>
                                <span className="text-[#64748b] block">Vibració màx.</span>
                                <strong className="text-[#4f46e5]">{s.maxAccel} m/s²</strong>
                              </div>
                              <div>
                                <span className="text-[#64748b] block">Alertes avui</span>
                                <strong className="text-[#0f172a]">{s.alertsToday}</strong>
                                <span className="text-[#64748b] ml-1">({s.dragEventsToday} mob.)</span>
                              </div>
                              <div>
                                <span className="text-[#64748b] block">Compliment</span>
                                <strong className="text-[#059669]">{s.complianceScore}%</strong>
                              </div>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>

                <div className="lg:col-span-5 space-y-6">
                  {renderSoundClassificationPanel()}

                  <div className="soft-card p-6 space-y-4">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="text-lg font-bold text-[#0f172a]">{selected.name}</h3>
                        <p className="text-[12px] text-[#64748b]">
                          Gateway: <strong className="text-[#475569]">{selected.gatewayId}</strong>
                        </p>
                      </div>
                      <StatusBadge status={sv.overallStatus} />
                    </div>

                    <div className="space-y-2 max-h-[340px] overflow-y-auto pr-1 tabular-nums">
                      {selected.tables.map((t) => (
                        <div
                          key={t.id}
                          className="p-3 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee] flex items-center justify-between gap-3 text-[12px]"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-[#0f172a] flex items-center gap-1.5">
                              <span>{t.name}</span>
                              {t.isPhysicalPoC && (
                                <span className="text-[10px] font-bold bg-[#1d4ed8] text-white px-1.5 py-0.5 rounded">
                                  PoC
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 mt-1">
                              <SoundClassBadge soundClass={t.aiSoundClass || 'Veu'} compact />
                              <span className="text-[#64748b] truncate">{t.causeLabel}</span>
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div className="font-bold text-[#0f172a]">
                              {t.dBA} dBA <span className="text-[#64748b] font-normal">({t.soundAdc} ADC)</span>
                            </div>
                            <div className="text-[11px] font-semibold text-[#4f46e5]">
                              {Number(t.accelMs2).toFixed(2)} m/s²
                            </div>
                          </div>
                          <StatusBadge status={t.status} />
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="soft-card p-6 space-y-3">
                    <h4 className="text-[14px] font-bold text-[#0f172a]">
                      Comparativa dBA mitjà (Top 10 establiments)
                    </h4>
                    <div className="h-52 -ml-4">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart
                          data={ranked.slice(0, 10).map((v) => ({
                            name: v.name.split(' ').slice(0, 2).join(' '),
                            avgDba: v.summary?.avgDba,
                            status: v.summary?.overallStatus
                          }))}
                        >
                          <CartesianGrid stroke="#e2e6ee" strokeDasharray="3 3" vertical={false} />
                          <XAxis
                            dataKey="name"
                            tick={{ fill: '#64748b', fontSize: 10 }}
                            axisLine={{ stroke: '#e2e6ee' }}
                            tickLine={false}
                            interval={0}
                          />
                          <YAxis
                            domain={[35, 95]}
                            tick={{ fill: '#64748b', fontSize: 11 }}
                            axisLine={false}
                            tickLine={false}
                            width={34}
                          />
                          <Tooltip
                            cursor={{ fill: 'rgba(29,78,216,0.05)' }}
                            contentStyle={{
                              background: '#ffffff',
                              border: '1px solid #e2e6ee',
                              borderRadius: 10,
                              fontSize: 12
                            }}
                          />
                          <Bar dataKey="avgDba" name="Mitjana (dBA)" radius={[6, 6, 0, 0]} barSize={24}>
                            {ranked.slice(0, 10).map((v) => (
                              <Cell
                                key={v.id}
                                fill={
                                  v.summary?.overallStatus === 'alert'
                                    ? '#dc2626'
                                    : v.summary?.overallStatus === 'warning'
                                    ? '#d97706'
                                    : '#059669'
                                }
                              />
                            ))}
                          </Bar>
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* VISTA 3: HISTÒRIC 14 DIES PER BAR */}
          {activeTab === 'history' && (
            <HistoryChartCard
              backendUrl={BACKEND_URL}
              venue={selected}
              venues={venues}
              showVenueSelector={true}
              thresholds={state.thresholds}
              lastHistoryEvent={lastHistoryEvent}
            />
          )}

          {/* VISTA 4: LÍMITS I ORDENANÇA */}
          {activeTab === 'ordinance' && (
            <>
              {renderOrdinanceForm(true)}

              <div className="soft-card p-6 space-y-4">
                <div>
                  <h3 className="text-[15px] font-bold text-[#0f172a] flex items-center gap-2">
                    <Eye className="w-4 h-4 text-[#1d4ed8]" />
                    <span>Previsualització en viu de l&apos;impacte sobre els bars</span>
                  </h3>
                  <p className="text-[13px] text-[#64748b] tabular-nums">
                    Estat resultant de cada establiment amb els valors dels sliders actuals ({form.soundWarningAdc}/{form.soundAlertAdc} ADC i {Number(form.motionWarningMs2).toFixed(1)}/{Number(form.motionAlertMs2).toFixed(1)} m/s²).
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5 max-h-[420px] overflow-y-auto pr-1 tabular-nums">
                  {venues.map((v) => {
                    const s = v.summary || {};
                    const isTargeted = thresholdScope === 'all' || thresholdScope === v.id;
                    const effectivePreviewTh = isTargeted ? form : (v.customThresholds || state.thresholds);
                    const previewStatus = previewVenueStatus(v, effectivePreviewTh);
                    return (
                      <div
                        key={v.id}
                        className={`p-4 rounded-lg border flex flex-col justify-between gap-3 transition-colors duration-150 ${
                          thresholdScope === v.id
                            ? 'bg-[#eff6ff] border-[#1d4ed8]'
                            : 'bg-[#f6f7f9] border-[#e2e6ee]'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <h4 className="text-[13px] font-bold text-[#0f172a] flex flex-wrap items-center gap-1.5">
                              <span className="truncate">{v.name}</span>
                              {v.customThresholds && (
                                <span className="text-[10px] font-semibold bg-[#1d4ed8] text-white px-1.5 py-0.5 rounded">
                                  Límit propi
                                </span>
                              )}
                            </h4>
                            <p className="text-[12px] text-[#64748b] truncate">{v.address}</p>
                          </div>
                          <StatusBadge status={previewStatus} />
                        </div>

                        <div className="flex items-center justify-between text-[12px] pt-2 border-t border-[#e2e6ee]">
                          <span>
                            Pic: <strong className="text-[#0f172a]">{s.maxAdc} ADC</strong> ({s.maxDba} dBA)
                          </span>
                          <span>
                            Vib: <strong className="text-[#4f46e5]">{s.maxAccel} m/s²</strong>
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </main>
      </div>

      {authModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="auth-modal-title"
          className="fixed inset-0 z-[1200] bg-slate-900/45 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={closeAuthModal}
        >
          <div
            className="bg-white border border-[#e2e6ee] rounded-xl shadow-2xl w-full max-w-sm p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-lg bg-[#eff6ff] border border-[#bfdbfe] text-[#1d4ed8] flex items-center justify-center shrink-0">
                  <Lock className="w-4 h-4" />
                </div>
                <div>
                  <h3 id="auth-modal-title" className="text-[15px] font-bold text-[#0f172a]">
                    Autorització requerida
                  </h3>
                  <p className="text-[12px] text-[#64748b]">
                    Introdueix la contrasenya per aplicar els canvis de llindars.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeAuthModal}
                aria-label="Tancar"
                className="p-1 rounded-lg text-[#64748b] hover:text-[#0f172a] hover:bg-[#f1f3f7] transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmAuth} className="space-y-3.5">
              <div>
                <label
                  htmlFor="thresholds-password-input"
                  className="text-[12px] font-semibold text-[#475569] block mb-1.5"
                >
                  Contrasenya
                </label>
                <input
                  id="thresholds-password-input"
                  type="password"
                  autoFocus
                  autoComplete="off"
                  value={authPassword}
                  onChange={(e) => {
                    setAuthPassword(e.target.value);
                    if (authError) setAuthError('');
                  }}
                  placeholder="Introdueix la contrasenya..."
                  className="w-full bg-[#f6f7f9] border border-[#e2e6ee] rounded-lg px-3 py-2 text-[14px] text-[#0f172a] focus:outline-none focus:border-[#1d4ed8]"
                />
                {authError && (
                  <p className="text-[12px] font-medium text-[#dc2626] mt-1.5">{authError}</p>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={closeAuthModal}
                  className="soft-pill px-3.5 py-2 text-[13px] font-medium cursor-pointer"
                >
                  Cancel·lar
                </button>
                <button
                  type="submit"
                  className="btn-periwinkle px-4 py-2 text-[13px] font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>Confirmar</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <AssistantChatWidget backendUrl={BACKEND_URL} />
    </div>
  );
}
