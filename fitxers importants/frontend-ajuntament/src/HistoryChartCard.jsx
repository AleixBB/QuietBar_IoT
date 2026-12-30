import React, { useState, useEffect, useMemo } from 'react';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock,
  Cpu,
  History,
  MessageSquare,
  Armchair,
  Car,
  Music
} from 'lucide-react';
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

const AI_CLASS_META = {
  'Veu': { Icon: MessageSquare, cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  'Soroll de cadires': { Icon: Armchair, cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  'Trànsit': { Icon: Car, cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  'Música': { Icon: Music, cls: 'bg-violet-50 text-violet-700 border-violet-200' }
};

function getMadridDateKey(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(ms));
}

function getMadridTimeLabel(ms, fallback) {
  if (!Number.isFinite(Number(ms))) return fallback;
  return new Intl.DateTimeFormat('ca-ES', {
    timeZone: 'Europe/Madrid',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(Number(ms)));
}

function formatDayShort(dateKey) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return new Intl.DateTimeFormat('ca-ES', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC'
  }).format(dt);
}

function buildLast14Days() {
  const days = [];
  const now = Date.now();
  for (let i = 13; i >= 0; i--) {
    const key = getMadridDateKey(now - i * 86400000);
    days.push({
      key,
      label: i === 0 ? 'Avui' : i === 1 ? 'Ahir' : formatDayShort(key),
      short: formatDayShort(key)
    });
  }
  return days;
}

function HistoryTooltip({ active, payload }) {
  if (!active || !payload || !payload.length) return null;
  const item = payload[0].payload;
  const aiName = item.dominantAiClass || 'Veu';
  const meta = AI_CLASS_META[aiName] || AI_CLASS_META['Veu'];
  const IconComp = meta.Icon;

  return (
    <div className="bg-white border border-[#e2e6ee] rounded-xl p-3.5 shadow-lg text-[13px] space-y-2 min-w-[235px]">
      <div className="flex items-center justify-between gap-3 border-b border-[#e2e6ee] pb-1.5">
        <span className="font-semibold text-[#0f172a] tabular-nums">
          {formatDayShort(item.dateKey)} · {item.timeLabel}
        </span>
        <span className="text-[12px] font-medium text-[#64748b] tabular-nums">
          {item.sampleCount} {item.sampleCount === 1 ? 'mostra' : 'mostres'}
        </span>
      </div>

      <div className="space-y-1 tabular-nums">
        <div className="flex items-center justify-between gap-4">
          <span className="text-[#0891b2] font-semibold">Soroll mitjà</span>
          <span className="font-semibold text-[#0f172a]">
            {item.avgSoundAdc} ADC ({item.avgDba} dBA)
          </span>
        </div>
        <div className="flex items-center justify-between gap-4 text-[12px] text-[#64748b]">
          <span>Pic (5 min)</span>
          <span className="font-medium">{item.maxSoundAdc} ADC ({item.maxDba} dBA)</span>
        </div>

        <div className="flex items-center justify-between gap-4 pt-1">
          <span className="text-[#4f46e5] font-semibold">Vibració mitjana</span>
          <span className="font-semibold text-[#4f46e5]">
            {Number(item.avgAccelMs2).toFixed(2)} m/s²
          </span>
        </div>
        <div className="flex items-center justify-between gap-4 text-[12px] text-[#64748b]">
          <span>Pic vibració</span>
          <span className="font-medium">{Number(item.maxAccelMs2).toFixed(2)} m/s²</span>
        </div>
      </div>

      <div className="pt-2 border-t border-[#e2e6ee] flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-[#64748b]">
          Soroll IA predominant
        </span>
        <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[12px] font-semibold ${meta.cls}`}>
          <IconComp className="w-3.5 h-3.5" />
          <span>{aiName}</span>
        </span>
      </div>
    </div>
  );
}

export default function HistoryChartCard({
  backendUrl,
  venue,
  venues = [],
  showVenueSelector = false,
  thresholds,
  lastHistoryEvent = null
}) {
  const days = useMemo(() => buildLast14Days(), []);
  const [selectedVenueId, setSelectedVenueId] = useState(venue?.id || venues[0]?.id || 'ven-001');
  const [selectedDay, setSelectedDay] = useState(days[days.length - 1].key);
  const [viewScope, setViewScope] = useState('day'); // 'day' | '14d'
  const [buckets, setBuckets] = useState([]);
  const [loading, setLoading] = useState(true);

  const activeVenueId = showVenueSelector ? selectedVenueId : (venue?.id || 'ven-001');
  const activeVenue = useMemo(
    () => (showVenueSelector ? venues.find((v) => v.id === activeVenueId) : venue) || venue || venues[0],
    [showVenueSelector, venues, activeVenueId, venue]
  );

  useEffect(() => {
    if (!showVenueSelector && venue?.id) {
      setSelectedVenueId(venue.id);
    }
  }, [showVenueSelector, venue?.id]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch(`${backendUrl}/api/history/${encodeURIComponent(activeVenueId)}`)
      .then((r) => r.json())
      .then((data) => {
        if (!cancelled) {
          setBuckets(Array.isArray(data.buckets) ? data.buckets : []);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [backendUrl, activeVenueId]);

  useEffect(() => {
    if (!lastHistoryEvent || lastHistoryEvent.venueId !== activeVenueId || !lastHistoryEvent.bucket) {
      return;
    }
    const incoming = lastHistoryEvent.bucket;
    setBuckets((prev) => {
      const idx = prev.findIndex((b) => b.bucketStartMs === incoming.bucketStartMs);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = incoming;
        return next;
      }
      return [...prev, incoming].sort((a, b) => a.bucketStartMs - b.bucketStartMs).slice(-4032);
    });
  }, [lastHistoryEvent, activeVenueId]);

  const normalizedBuckets = useMemo(
    () =>
      buckets.map((b) => {
        const hasMs = Number.isFinite(Number(b.bucketStartMs));
        const dateKey = hasMs ? getMadridDateKey(Number(b.bucketStartMs)) : b.dateKey;
        const timeLabel = hasMs ? getMadridTimeLabel(Number(b.bucketStartMs), b.timeLabel) : b.timeLabel;
        return { ...b, dateKey, timeLabel };
      }),
    [buckets]
  );

  const dayCounts = useMemo(() => {
    const map = {};
    normalizedBuckets.forEach((b) => {
      map[b.dateKey] = (map[b.dateKey] || 0) + 1;
    });
    return map;
  }, [normalizedBuckets]);

  const chartData = useMemo(() => {
    const base = viewScope === 'day'
      ? normalizedBuckets.filter((b) => b.dateKey === selectedDay)
      : normalizedBuckets;
    return base.map((b) => ({
      ...b,
      axisLabel: viewScope === 'day' ? b.timeLabel : `${formatDayShort(b.dateKey)} ${b.timeLabel}`
    }));
  }, [normalizedBuckets, viewScope, selectedDay]);

  const dayStats = useMemo(() => {
    if (chartData.length === 0) return null;
    const avgAdc = (chartData.reduce((a, b) => a + b.avgSoundAdc, 0) / chartData.length).toFixed(1);
    const maxAdc = Math.max(...chartData.map((b) => b.maxSoundAdc || 0));
    const avgVib = (chartData.reduce((a, b) => a + b.avgAccelMs2, 0) / chartData.length).toFixed(2);
    const totalSamples = chartData.reduce((a, b) => a + (b.sampleCount || 0), 0);
    const classTally = {};
    chartData.forEach((b) => {
      const cls = b.dominantAiClass || 'Veu';
      classTally[cls] = (classTally[cls] || 0) + 1;
    });
    const topClass = Object.entries(classTally).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Veu';
    return { avgAdc, maxAdc, avgVib, totalSamples, topClass };
  }, [chartData]);

  const dayIndex = days.findIndex((d) => d.key === selectedDay);
  const goPrevDay = () => {
    if (dayIndex > 0) setSelectedDay(days[dayIndex - 1].key);
  };
  const goNextDay = () => {
    if (dayIndex >= 0 && dayIndex < days.length - 1) setSelectedDay(days[dayIndex + 1].key);
  };

  const th = activeVenue?.summary?.thresholds || thresholds || { soundWarningAdc: 28, soundAlertAdc: 40 };
  const TopClassIcon = (dayStats && (AI_CLASS_META[dayStats.topClass]?.Icon || MessageSquare)) || MessageSquare;

  return (
    <div className="soft-card p-6 sm:p-7 space-y-5">
      {/* Capçalera */}
      <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-[#e2e6ee]">
        <div>
          <h3 className="text-lg font-bold text-[#0f172a] flex items-center gap-2">
            <History className="w-4 h-4 text-[#1d4ed8]" />
            <span>Històric de sensors reals: {activeVenue?.name || 'Local'}</span>
          </h3>
          <p className="text-[13px] text-[#64748b] mt-1">
            Mitjanes cada 5 minuts dels últims 14 dies calculades exclusivament amb lectures reals dels dispositius IoT.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {showVenueSelector && venues.length > 0 && (
            <select
              value={activeVenueId}
              onChange={(e) => setSelectedVenueId(e.target.value)}
              className="text-[13px] bg-white text-[#0f172a] border border-[#e2e6ee] rounded-lg px-3 py-1.5 font-medium focus:outline-none focus:border-[#1d4ed8] cursor-pointer max-w-[240px]"
            >
              {venues.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          )}

          <div className="inline-flex items-center rounded-lg border border-[#e2e6ee] bg-[#f1f3f7] p-0.5">
            <button
              type="button"
              onClick={() => setViewScope('day')}
              className={`px-3 py-1.5 rounded-md text-[13px] font-medium transition-colors duration-150 cursor-pointer ${
                viewScope === 'day' ? 'bg-white text-[#0f172a] shadow-xs' : 'text-[#64748b] hover:text-[#0f172a]'
              }`}
            >
              Per dia
            </button>
            <button
              type="button"
              onClick={() => setViewScope('14d')}
              className={`px-3 py-1.5 rounded-md text-[13px] font-medium transition-colors duration-150 cursor-pointer ${
                viewScope === '14d' ? 'bg-white text-[#0f172a] shadow-xs' : 'text-[#64748b] hover:text-[#0f172a]'
              }`}
            >
              Últims 14 dies
            </button>
          </div>
        </div>
      </div>

      {/* Navegador dels últims 14 dies */}
      {viewScope === 'day' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={goPrevDay}
                disabled={dayIndex <= 0}
                className="soft-pill px-3 py-1.5 text-[13px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ChevronLeft className="w-4 h-4" />
                <span>Dia anterior</span>
              </button>
              <div className="px-3.5 py-1.5 rounded-lg bg-[#f1f3f7] text-[#0f172a] text-[13px] font-semibold flex items-center gap-1.5 border border-[#e2e6ee] tabular-nums">
                <Calendar className="w-3.5 h-3.5 text-[#1d4ed8]" />
                <span>{days[dayIndex]?.label} ({selectedDay})</span>
              </div>
              <button
                type="button"
                onClick={goNextDay}
                disabled={dayIndex >= days.length - 1}
                className="soft-pill px-3 py-1.5 text-[13px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <span>Dia següent</span>
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center gap-4 text-[13px] font-medium text-[#475569]">
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-[#0891b2]" /> Soroll
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-[#4f46e5]" /> Vibració
              </span>
            </div>
          </div>

          {/* Tira de 14 dies */}
          <div className="flex gap-1.5 overflow-x-auto pb-1">
            {days.map((d) => {
              const count = dayCounts[d.key] || 0;
              const isSelected = d.key === selectedDay;
              return (
                <button
                  key={d.key}
                  type="button"
                  onClick={() => setSelectedDay(d.key)}
                  className={`px-3 py-1.5 rounded-lg text-[12px] font-medium shrink-0 border transition-colors duration-150 cursor-pointer flex items-center gap-1.5 tabular-nums ${
                    isSelected
                      ? 'bg-[#1d4ed8] text-white border-[#1d4ed8]'
                      : count > 0
                      ? 'bg-white text-[#0f172a] border-[#059669]/40 hover:bg-[#f6f7f9]'
                      : 'bg-[#f6f7f9] text-[#64748b] border-[#e2e6ee] hover:text-[#0f172a]'
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      isSelected ? 'bg-white' : count > 0 ? 'bg-[#059669]' : 'bg-[#cbd5e1]'
                    }`}
                  />
                  <span>{d.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {viewScope === '14d' && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[13px] font-medium text-[#475569] flex items-center gap-1.5 tabular-nums">
            <Clock className="w-4 h-4 text-[#1d4ed8]" />
            <span>Finestra completa dels últims 14 dies ({buckets.length} blocs de 5 minuts registrats)</span>
          </span>
          <div className="flex items-center gap-4 text-[13px] font-medium text-[#475569]">
            <span className="flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full bg-[#0891b2]" /> Soroll
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full bg-[#4f46e5]" /> Vibració
            </span>
          </div>
        </div>
      )}

      {/* Resum de mètriques del període seleccionat */}
      {dayStats && (
        <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-[#e2e6ee] border border-[#e2e6ee] rounded-lg bg-[#f6f7f9] tabular-nums">
          <div className="p-3.5">
            <span className="text-[#64748b] block text-[12px] font-medium">Soroll mitjà</span>
            <strong className="font-display text-base font-bold text-[#0f172a] mt-0.5 block">{dayStats.avgAdc} ADC</strong>
            <span className="block text-[12px] text-[#64748b]">Pic màx: {dayStats.maxAdc} ADC</span>
          </div>
          <div className="p-3.5">
            <span className="text-[#64748b] block text-[12px] font-medium">Vibració mitjana</span>
            <strong className="font-display text-base font-bold text-[#4f46e5] mt-0.5 block">{dayStats.avgVib} m/s²</strong>
            <span className="block text-[12px] text-[#64748b]">Escala independent</span>
          </div>
          <div className="p-3.5">
            <span className="text-[#64748b] block text-[12px] font-medium">Tipus IA predominant</span>
            <strong className="font-display text-base font-bold text-[#0f172a] mt-0.5 flex items-center gap-1.5">
              <TopClassIcon className="w-4 h-4 text-[#1d4ed8] shrink-0" />
              <span>{dayStats.topClass}</span>
            </strong>
            <span className="block text-[12px] text-[#64748b]">Passa el ratolí pel gràfic</span>
          </div>
          <div className="p-3.5">
            <span className="text-[#64748b] block text-[12px] font-medium">Lectures reals desades</span>
            <strong className="font-display text-base font-bold text-[#059669] mt-0.5 block">{dayStats.totalSamples}</strong>
            <span className="block text-[12px] text-[#64748b]">{chartData.length} blocs de 5 min</span>
          </div>
        </div>
      )}

      {/* Gràfica amb doble escala */}
      {loading ? (
        <div className="h-64 rounded-lg bg-[#f6f7f9] border border-[#e2e6ee] flex items-center justify-center text-[13px] text-[#64748b] font-medium">
          Carregant històric real dels últims 14 dies...
        </div>
      ) : chartData.length === 0 ? (
        <div className="h-64 rounded-lg bg-[#f6f7f9] border border-dashed border-[#cbd5e1] flex flex-col items-center justify-center text-center p-6 space-y-2">
          <div className="w-10 h-10 rounded-lg bg-white border border-[#e2e6ee] text-[#1d4ed8] flex items-center justify-center">
            <Cpu className="w-5 h-5" />
          </div>
          <p className="text-[14px] font-semibold text-[#0f172a]">
            Encara no hi ha dades reals per a {viewScope === 'day' ? `aquest dia (${selectedDay})` : 'aquest local'}
          </p>
          <p className="text-[13px] text-[#64748b] max-w-md">
            L&apos;històric registra automàticament 1 resum cada 5 minuts únicament amb lectures enviades per dispositius físics (<code>source: &quot;hardware_live&quot;</code>).
          </p>
        </div>
      ) : (
        <div className="h-72">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={chartData} margin={{ top: 8, right: 8, left: 10, bottom: 0 }}>
              <defs>
                <linearGradient id="histCyanGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#0891b2" stopOpacity={0.25} />
                  <stop offset="95%" stopColor="#0891b2" stopOpacity={0.0} />
                </linearGradient>
                <linearGradient id="histIndigoGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#4f46e5" stopOpacity={0.22} />
                  <stop offset="95%" stopColor="#4f46e5" stopOpacity={0.0} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke="#e2e6ee" strokeDasharray="3 3" vertical={false} />
              <XAxis
                dataKey="axisLabel"
                tick={{ fill: '#64748b', fontSize: 11 }}
                axisLine={{ stroke: '#e2e6ee' }}
                tickLine={false}
                minTickGap={30}
              />
              <YAxis
                yAxisId="sound"
                orientation="left"
                domain={[0, (dataMax) => Math.max(75, (th.soundAlertAdc || 40) + 25, Math.ceil((dataMax || 0) * 1.15))]}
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
              <Tooltip content={<HistoryTooltip />} />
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
                dataKey="avgSoundAdc"
                name="Soroll mitjà (ADC)"
                stroke="#0891b2"
                strokeWidth={2.5}
                fill="url(#histCyanGrad)"
                isAnimationActive={false}
              />
              <Area
                yAxisId="vibration"
                type="monotone"
                dataKey="avgAccelMs2"
                name="Vibració mitjana (m/s²)"
                stroke="#4f46e5"
                strokeWidth={2}
                fill="url(#histIndigoGrad)"
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
