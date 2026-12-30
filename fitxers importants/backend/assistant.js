// ============================================================================
// QuietVenue Assistant — Motor Híbrid 0 € (Analítica Local + LLM Gratuït Opcional)
// ============================================================================

const madridFullDateFmt = new Intl.DateTimeFormat('ca-ES', {
  timeZone: 'Europe/Madrid',
  dateStyle: 'short',
  timeStyle: 'medium',
  hour12: false
});

const madridHourFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Madrid',
  hour: '2-digit',
  hour12: false
});

const madridWeekdayFmt = new Intl.DateTimeFormat('ca-ES', {
  timeZone: 'Europe/Madrid',
  weekday: 'long'
});

function normText(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getActiveLlmConfig() {
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
    return {
      provider: 'gemini',
      model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      apiKey: process.env.GEMINI_API_KEY.trim()
    };
  }
  if (process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim()) {
    return {
      provider: 'groq',
      model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
      apiKey: process.env.GROQ_API_KEY.trim()
    };
  }
  return { provider: 'local', model: 'QuietVenue Analytics Engine', apiKey: null };
}

function summarizeHistoryWindow(historyVenues, venuesById, cutoffMs) {
  const perVenue = [];
  const byHour = Array.from({ length: 24 }, (_, h) => ({
    hour: String(h).padStart(2, '0'),
    sumAdc: 0,
    sumDba: 0,
    maxDba: 0,
    buckets: 0,
    samples: 0,
    aiCounts: {}
  }));
  const byWeekday = {};

  let totalBuckets = 0;
  let totalSamples = 0;

  Object.entries(historyVenues || {}).forEach(([venueId, buckets]) => {
    if (!Array.isArray(buckets) || buckets.length === 0) return;
    const recent = buckets.filter((b) => b && Number(b.bucketStartMs) >= cutoffMs);
    if (recent.length === 0) return;

    const vMeta = venuesById.get(venueId);
    let sumAdc = 0;
    let sumDba = 0;
    let sumVib = 0;
    let maxAdc = 0;
    let maxDba = 0;
    let maxVib = 0;
    let sampleSum = 0;
    const aiCounts = {};
    const venueHourMap = new Map();

    recent.forEach((b) => {
      const n = Math.max(1, Number(b.sampleCount || 1));
      const bAdc = Number(b.avgSoundAdc || 0);
      const bDba = Number(b.avgDba || 0);
      const bVib = Number(b.avgAccelMs2 || 0);
      sumAdc += bAdc * n;
      sumDba += bDba * n;
      sumVib += bVib * n;
      sampleSum += n;
      maxAdc = Math.max(maxAdc, Number(b.maxSoundAdc || bAdc));
      maxDba = Math.max(maxDba, Number(b.maxDba || bDba));
      maxVib = Math.max(maxVib, Number(b.maxAccelMs2 || bVib));

      const dom = b.dominantAiClass || 'Veu';
      aiCounts[dom] = (aiCounts[dom] || 0) + n;

      const dt = new Date(Number(b.bucketStartMs));
      const hStr = madridHourFmt.format(dt).padStart(2, '0');
      const hIdx = Math.min(23, Math.max(0, Number(hStr) || 0));
      const wName = madridWeekdayFmt.format(dt);

      const vh = venueHourMap.get(hStr) || { sumDba: 0, count: 0 };
      vh.sumDba += bDba * n;
      vh.count += n;
      venueHourMap.set(hStr, vh);

      const bh = byHour[hIdx];
      bh.sumAdc += bAdc * n;
      bh.sumDba += bDba * n;
      bh.maxDba = Math.max(bh.maxDba, Number(b.maxDba || bDba));
      bh.buckets += 1;
      bh.samples += n;
      bh.aiCounts[dom] = (bh.aiCounts[dom] || 0) + n;

      if (!byWeekday[wName]) {
        byWeekday[wName] = { weekday: wName, sumDba: 0, samples: 0, buckets: 0 };
      }
      byWeekday[wName].sumDba += bDba * n;
      byWeekday[wName].samples += n;
      byWeekday[wName].buckets += 1;
    });

    totalBuckets += recent.length;
    totalSamples += sampleSum;

    let topClass = 'Veu';
    let topCnt = -1;
    Object.entries(aiCounts).forEach(([cls, cnt]) => {
      if (cnt > topCnt) {
        topCnt = cnt;
        topClass = cls;
      }
    });

    let peakHour = null;
    let peakHourAvgDba = -1;
    venueHourMap.forEach((val, hStr) => {
      const avg = val.sumDba / val.count;
      if (avg > peakHourAvgDba) {
        peakHourAvgDba = avg;
        peakHour = hStr;
      }
    });

    perVenue.push({
      venueId,
      venueName: vMeta?.name || venueId,
      address: vMeta?.address || '',
      avgSoundAdc: Number((sumAdc / sampleSum).toFixed(1)),
      avgDba: Number((sumDba / sampleSum).toFixed(1)),
      avgAccelMs2: Number((sumVib / sampleSum).toFixed(2)),
      maxSoundAdc: maxAdc,
      maxDba: Number(maxDba.toFixed(1)),
      maxAccelMs2: Number(maxVib.toFixed(2)),
      bucketsCount: recent.length,
      sampleCount: sampleSum,
      dominantAiClass: topClass,
      peakHourMadrid: peakHour ? `${peakHour}:00–${peakHour}:59` : null,
      peakHourAvgDba: peakHour ? Number(peakHourAvgDba.toFixed(1)) : null
    });
  });

  perVenue.sort((a, b) => b.avgDba - a.avgDba || b.maxDba - a.maxDba);

  const populatedHours = byHour
    .filter((h) => h.samples > 0)
    .map((h) => {
      let dom = 'Veu';
      let best = -1;
      Object.entries(h.aiCounts).forEach(([k, c]) => {
        if (c > best) {
          best = c;
          dom = k;
        }
      });
      return {
        hour: h.hour,
        rangeLabel: `${h.hour}:00–${h.hour}:59`,
        avgDba: Number((h.sumDba / h.samples).toFixed(1)),
        avgSoundAdc: Number((h.sumAdc / h.samples).toFixed(1)),
        maxDba: Number(h.maxDba.toFixed(1)),
        samples: h.samples,
        dominantAiClass: dom
      };
    })
    .sort((a, b) => b.avgDba - a.avgDba);

  const weekdaysRanked = Object.values(byWeekday)
    .map((w) => ({
      weekday: w.weekday,
      avgDba: Number((w.sumDba / w.samples).toFixed(1)),
      samples: w.samples,
      buckets: w.buckets
    }))
    .sort((a, b) => b.avgDba - a.avgDba);

  return {
    hasRealData: perVenue.length > 0,
    totalBuckets,
    totalSamples,
    venuesRanked: perVenue,
    peakHours: populatedHours.slice(0, 5),
    quietestHour: populatedHours.length ? populatedHours[populatedHours.length - 1] : null,
    weekdaysRanked
  };
}

function buildAssistantAnalytics({ state, historyStore, computeVenueSummary, AI_SOUND_CLASSES }) {
  const now = new Date();
  const nowMs = now.getTime();
  const venuesWithSummary = (state.venues || []).map((v) => ({
    id: v.id,
    name: v.name,
    address: v.address,
    district: v.district,
    isPoCVenue: Boolean(v.isPoCVenue),
    customThresholds: v.customThresholds || null,
    summary: computeVenueSummary(v)
  }));

  const venuesById = new Map(venuesWithSummary.map((v) => [v.id, v]));

  const soundClassCounts = {};
  AI_SOUND_CLASSES.forEach((cls) => {
    soundClassCounts[cls] = 0;
  });
  venuesWithSummary.forEach((v) => {
    const cls = v.summary.aiSoundClass || 'Veu';
    soundClassCounts[cls] = (soundClassCounts[cls] || 0) + 1;
  });

  const cityAvgDba = venuesWithSummary.length
    ? Number((venuesWithSummary.reduce((a, v) => a + (v.summary.avgDba || 0), 0) / venuesWithSummary.length).toFixed(1))
    : 0;

  const alertVenues = venuesWithSummary
    .filter((v) => v.summary.overallStatus === 'alert')
    .sort((a, b) => b.summary.avgDba - a.summary.avgDba);

  const warningVenues = venuesWithSummary
    .filter((v) => v.summary.overallStatus === 'warning')
    .sort((a, b) => b.summary.avgDba - a.summary.avgDba);

  const byAvgDba = [...venuesWithSummary].sort((a, b) => b.summary.avgDba - a.summary.avgDba);
  const byAlertsToday = [...venuesWithSummary].sort((a, b) => b.summary.alertsToday - a.summary.alertsToday);
  const byDragToday = [...venuesWithSummary].sort((a, b) => b.summary.dragEventsToday - a.summary.dragEventsToday);
  const quietest = [...venuesWithSummary].sort(
    (a, b) => b.summary.complianceScore - a.summary.complianceScore || a.summary.avgDba - b.summary.avgDba
  );

  const history7d = summarizeHistoryWindow(historyStore?.venues, venuesById, nowMs - 7 * 24 * 60 * 60 * 1000);
  const history14d = summarizeHistoryWindow(historyStore?.venues, venuesById, nowMs - 14 * 24 * 60 * 60 * 1000);

  const customThresholdVenues = venuesWithSummary
    .filter((v) => Boolean(v.customThresholds))
    .map((v) => ({
      id: v.id,
      name: v.name,
      soundWarningAdc: v.customThresholds.soundWarningAdc,
      soundAlertAdc: v.customThresholds.soundAlertAdc,
      motionAlertMs2: v.customThresholds.motionAlertMs2
    }));

  const pocVenue = venuesWithSummary.find((v) => v.isPoCVenue) || venuesWithSummary[0];

  const compactItem = (v) => ({
    id: v.id,
    name: v.name,
    address: v.address,
    district: v.district,
    status: v.summary.overallStatus,
    avgDba: v.summary.avgDba,
    avgAdc: v.summary.avgAdc,
    maxDba: v.summary.maxDba,
    maxAccel: v.summary.maxAccel,
    alertsToday: v.summary.alertsToday,
    dragEventsToday: v.summary.dragEventsToday,
    complianceScore: v.summary.complianceScore,
    aiSoundClass: v.summary.aiSoundClass
  });

  return {
    generatedAtSpain: madridFullDateFmt.format(now),
    spainTimeNow: `${madridHourFmt.format(now)}:${String(now.getMinutes()).padStart(2, '0')} (${madridWeekdayFmt.format(now)})`,
    city: {
      totalVenues: venuesWithSummary.length,
      avgDba: cityAvgDba,
      inAlertCount: alertVenues.length,
      inWarningCount: warningVenues.length,
      calmCount: venuesWithSummary.length - alertVenues.length - warningVenues.length,
      totalAlertsToday: venuesWithSummary.reduce((a, v) => a + (v.summary.alertsToday || 0), 0),
      totalDragToday: venuesWithSummary.reduce((a, v) => a + (v.summary.dragEventsToday || 0), 0),
      soundClassCounts
    },
    thresholds: state.thresholds,
    customThresholdVenues,
    edgeConnection: state.edgeConnection,
    pocVenue: pocVenue ? compactItem(pocVenue) : null,
    alertVenues: alertVenues.map(compactItem),
    warningVenues: warningVenues.map(compactItem),
    topLoudestNow: byAvgDba.slice(0, 10).map(compactItem),
    topAlertsToday: byAlertsToday.slice(0, 8).map(compactItem),
    topDragToday: byDragToday.slice(0, 8).map(compactItem),
    quietestBars: quietest.slice(0, 6).map(compactItem),
    history7d,
    history14d,
    venuesIndex: venuesWithSummary.map(compactItem)
  };
}

function findMentionedVenue(question, venuesIndex, history = []) {
  const findInText = (txt) => {
    const q = normText(txt);
    if (!q) return null;
    let best = null;
    let bestLen = 0;
    venuesIndex.forEach((v) => {
      const vn = normText(v.name);
      if (!vn) return;
      if (vn.length >= 4 && q.includes(vn) && vn.length > bestLen) {
        best = v;
        bestLen = vn.length;
        return;
      }
      const noPrefix = vn.replace(/^(bar|restaurant|cafe|cafeteria|forn|fleca|granja|taverna)\s+/, '').trim();
      if (noPrefix.length >= 5 && q.includes(noPrefix) && noPrefix.length > bestLen) {
        best = v;
        bestLen = noPrefix.length;
      }
    });
    return best;
  };

  const direct = findInText(question);
  if (direct) return direct;

  if (Array.isArray(history)) {
    for (let i = history.length - 1; i >= 0; i--) {
      const hit = findInText(history[i]?.text || '');
      if (hit) return hit;
    }
  }
  return null;
}

function answerLocally(question, analytics, history = []) {
  const q = normText(question);
  const { city, thresholds, edgeConnection, pocVenue, alertVenues, warningVenues } = analytics;
  const mentioned = findMentionedVenue(question, analytics.venuesIndex, history);

  const isPeakHours =
    /quan\b|hora|hores|franja|horari|acostuma|pic\b|dies\b|dia de la setmana|cap de setmana/.test(q);
  const isTimeRangeHistory =
    /setmana|7 dies|14 dies|historic|ultims dies|passada|dies/.test(q);
  const isLoudest =
    /mes soroll|mes alt|mes elevat|sorollos|ranking|top\b|pic maxim|mes decibels|mes dba|qui fa mes/.test(q);
  const isAlertQuery =
    /\balerta\b|alertes|avis\b|avisos|infracc|incidenc|superat|supera/.test(q);
  const isDragQuery =
    /cadir|arrosseg|vibrac|impact|mobiliari/.test(q);
  const isAiClassQuery =
    /tipus de soroll|classific|predomina|font sonora|ia\b|transit|musica|veu/.test(q);
  const isThresholdQuery =
    /llindar|limit|ordenanc|configur|normativa|decibels permes/.test(q);
  const isQuietQuery =
    /tranquil|menys soroll|millor compliment|compliment|silenci/.test(q);
  const isPocQuery =
    /prototip|poc\b|arduino|sensor real|placa|hardware|garbi/.test(q);

  // 1. Consulta horària ("Quan acostuma a fer més soroll?")
  if (isPeakHours) {
    const win = q.includes('14 dies') ? analytics.history14d : analytics.history7d;
    const hMatch = mentioned
      ? win.venuesRanked.find((v) => v.venueId === mentioned.id)
      : null;

    if (hMatch && hMatch.peakHourMadrid) {
      const lines = [
        `Segons l'històric real de sensors a **${hMatch.venueName}** (horari d'Espanya, \`Europe/Madrid\`):`,
        `• Franja amb més soroll mitjà: **${hMatch.peakHourMadrid}** (**${hMatch.peakHourAvgDba} dBA** de mitjana).`,
        `• Mitjana del període: **${hMatch.avgDba} dBA** (${hMatch.avgSoundAdc} ADC) · Pic màxim: **${hMatch.maxDba} dBA**.`,
        `• So predominant: **${hMatch.dominantAiClass}** (${hMatch.sampleCount} lectures reals).`
      ];
      return lines.join('\n');
    }

    if (win.hasRealData && win.peakHours.length > 0) {
      const topH = win.peakHours[0];
      const topDay = win.weekdaysRanked[0];
      const lines = [
        `Segons les lectures reals guardades (${q.includes('14 dies') ? 'últims 14 dies' : 'última setmana'}, horari \`Europe/Madrid\`):`,
        `• **Franja punta global:** **${topH.rangeLabel}** amb **${topH.avgDba} dBA** de mitjana (pic ${topH.maxDba} dBA, soroll predominant: ${topH.dominantAiClass}).`,
        ...win.peakHours.slice(1, 3).map(
          (h, idx) => `• #${idx + 2} **${h.rangeLabel}**: ${h.avgDba} dBA (${h.samples} mostres reals).`
        )
      ];
      if (topDay) {
        lines.push(`• **Dia amb més intensitat:** ${topDay.weekday} (**${topDay.avgDba} dBA** de mitjana).`);
      }
      return lines.join('\n');
    }

    return [
      `Encara no hi ha blocs històrics reals (\`hardware_live\`) acumulats per calcular franges horàries reals dels últims dies.`,
      `• L'històric només registra les dades del prototip físic (\`${pocVenue?.name}\` · \`ven-001\`) quan envia paquets reals cada 5 minuts en horari \`Europe/Madrid\`.`,
      `• **Ara mateix (${analytics.spainTimeNow})**, els bars amb més activitat en directe són **${analytics.topLoudestNow[0]?.name}** (${analytics.topLoudestNow[0]?.avgDba} dBA) i **${analytics.topLoudestNow[1]?.name}** (${analytics.topLoudestNow[1]?.avgDba} dBA).`,
      `• El límit nocturn/vespre vigent al monitoratge canvia automàticament amb l'ordenança (${thresholds.schedulePreset}: alerta a ${thresholds.soundAlertAdc} ADC / ${thresholds.soundAlertDba} dBA).`
    ].join('\n');
  }

  // 2. Consulta específica d'un bar concret
  if (mentioned && !isLoudest) {
    const h7 = analytics.history7d.venuesRanked.find((v) => v.venueId === mentioned.id);
    const statusTxt =
      mentioned.status === 'alert' ? 'En ALERTA' : mentioned.status === 'warning' ? 'En AVÍS' : 'En calma';
    const lines = [
      `**${mentioned.name}** (${mentioned.address}) — **${statusTxt}**:`,
      `• Nivell actual: **${mentioned.avgDba} dBA** (${mentioned.avgAdc} ADC) · Pic d'avui: **${mentioned.maxDba} dBA**.`,
      `• Vibració màxima: **${mentioned.maxAccel} m/s²** · So IA: **${mentioned.aiSoundClass}**.`,
      `• Inccidències avui: **${mentioned.alertsToday} alertes** (${mentioned.dragEventsToday} per mobiliari) · Compliment: **${mentioned.complianceScore}%**.`.replace('Inccidències', 'Incidències')
    ];
    if (h7) {
      lines.push(
        `• Històric real 7 dies: **${h7.avgDba} dBA** de mitjana (${h7.sampleCount} mostres)${h7.peakHourMadrid ? `, hora punta ${h7.peakHourMadrid}` : ''}.`
      );
    }
    return lines.join('\n');
  }

  // 3. Qui ha fet més soroll (última setmana / 14 dies / avui)
  if (isLoudest || isTimeRangeHistory) {
    const win = q.includes('14 dies') ? analytics.history14d : analytics.history7d;
    const periodLabel = q.includes('14 dies') ? 'últims 14 dies' : 'última setmana (7 dies)';

    if (isTimeRangeHistory && win.hasRealData) {
      const topList = win.venuesRanked.slice(0, 5);
      const lines = [
        `Dades reals de l'**${periodLabel}** (${win.totalSamples} mostres reals registrades):`,
        ...topList.map(
          (v, idx) =>
            `${idx + 1}. **${v.venueName}** — Mitjana **${v.avgDba} dBA** (${v.avgSoundAdc} ADC), pic **${v.maxDba} dBA**, font principal **${v.dominantAiClass}**${v.peakHourMadrid ? ` (franja punta ${v.peakHourMadrid})` : ''}.`
        )
      ];
      if (win.venuesRanked.length === 1) {
        lines.push(
          `Nota: de moment només hi ha 1 prototip físic real instal·lat (\`${win.venuesRanked[0].venueName}\`). A la xarxa municipal simulada en directe avui lideren **${analytics.topAlertsToday[0]?.name}** (${analytics.topAlertsToday[0]?.alertsToday} alertes) i **${analytics.topLoudestNow[0]?.name}** (${analytics.topLoudestNow[0]?.avgDba} dBA).`
        );
      }
      return lines.join('\n');
    }

    const lines = [];
    if (isTimeRangeHistory && !win.hasRealData) {
      lines.push(
        `Encara no hi ha lectures reals (\`hardware_live\`) guardades a l'històric de l'${periodLabel}; tan bon punt la placa física enviï dades, s'aniran acumulant automàticament.`
      );
      lines.push(`**Rànquing en directe i incidències d'avui entre els ${city.totalVenues} bars:**`);
    } else {
      lines.push(`**Top 5 bars amb més soroll actualment a Molins de Rei (${analytics.spainTimeNow}):**`);
    }

    analytics.topLoudestNow.slice(0, 5).forEach((v, idx) => {
      lines.push(
        `${idx + 1}. **${v.name}** (${v.address}) — **${v.avgDba} dBA** (${v.avgAdc} ADC) · ${v.alertsToday} alertes avui · ${v.aiSoundClass}`
      );
    });
    return lines.join('\n');
  }

  // 4. Bars en alerta o avís
  if (isAlertQuery) {
    if (alertVenues.length === 0 && warningVenues.length === 0) {
      return `Ara mateix totes les **${city.totalVenues} terrasses** operen dins dels límits municipals (mitjana ciutat **${city.avgDba} dBA**).`;
    }
    const lines = [
      `Estat actual: **${alertVenues.length} bars en alerta** i **${warningVenues.length} en avís preventiu** (total d'incidències avui: **${city.totalAlertsToday}**):`
    ];
    alertVenues.slice(0, 6).forEach((v) => {
      lines.push(`• **Alerta — ${v.name}**: **${v.avgDba} dBA** (${v.avgAdc} ADC), vibració ${v.maxAccel} m/s² (${v.aiSoundClass}).`);
    });
    if (warningVenues.length > 0) {
      lines.push(
        `• **En avís:** ${warningVenues.slice(0, 5).map((v) => `${v.name} (${v.avgDba} dBA)`).join(', ')}${warningVenues.length > 5 ? ` i ${warningVenues.length - 5} més` : ''}.`
      );
    }
    return lines.join('\n');
  }

  // 5. Arrossegaments / cadires / vibracions
  if (isDragQuery) {
    const lines = [
      `Avui s'han registrat **${city.totalDragToday} incidències d'arrossegament o impacte de mobiliari** a la ciutat.`,
      `**Bars amb més esdeveniments de vibració avui:**`,
      ...analytics.topDragToday.slice(0, 5).map(
        (v, idx) => `${idx + 1}. **${v.name}** — **${v.dragEventsToday} arrossegaments** (vibració màx. ${v.maxAccel} m/s², ${v.avgDba} dBA).`
      )
    ];
    return lines.join('\n');
  }

  // 6. Classificació IA del soroll
  if (isAiClassQuery) {
    const sortedClasses = Object.entries(city.soundClassCounts).sort((a, b) => b[1] - a[1]);
    return [
      `Distribució actual de fonts sonores classificades per la IA entre els **${city.totalVenues} locals**:`,
      ...sortedClasses.map(([cls, cnt]) => `• **${cls}**: **${cnt} bars**`),
      `El so predominant global ara mateix és **${sortedClasses[0]?.[0] || 'Veu'}**.`
    ].join('\n');
  }

  // 7. Límits i ordenança
  if (isThresholdQuery) {
    const lines = [
      `**Límits municipals globals vigents** (perfil \`${thresholds.schedulePreset}\`):`,
      `• Soroll: Avís a **${thresholds.soundWarningAdc} ADC (${thresholds.soundWarningDba} dBA)** · Alerta a **${thresholds.soundAlertAdc} ADC (${thresholds.soundAlertDba} dBA)**.`,
      `• Vibració: Avís a **${thresholds.motionWarningMs2} m/s²** · Alerta a **${thresholds.motionAlertMs2} m/s²**.`,
      `• Intervals: Normal **${thresholds.normalIntervalMs} ms** · Alerta **${thresholds.alertIntervalMs} ms** · Retorn a calma **${thresholds.quietTimeRequiredMs} ms**.`
    ];
    if (analytics.customThresholdVenues.length > 0) {
      lines.push(
        `• Locals amb límit individual propi: ${analytics.customThresholdVenues.map((v) => `${v.name} (${v.soundAlertAdc} ADC)`).join(', ')}.`
      );
    } else {
      lines.push(`• Tots els ${city.totalVenues} bars comparteixen ara mateix els límits globals.`);
    }
    return lines.join('\n');
  }

  // 8. Bars més tranquils / millor compliment
  if (isQuietQuery) {
    return [
      `**Bars amb millor compliment acústic i menys soroll ara mateix:**`,
      ...analytics.quietestBars.slice(0, 5).map(
        (v, idx) => `${idx + 1}. **${v.name}** — **${v.complianceScore}% compliment** · **${v.avgDba} dBA** (${v.alertsToday} alertes avui)`
      )
    ].join('\n');
  }

  // 9. Prototip físic / PoC
  if (isPocQuery && pocVenue) {
    const h14 = analytics.history14d.venuesRanked.find((v) => v.venueId === pocVenue.id);
    const lines = [
      `**Prototip físic PoC:** instal·lat a **${pocVenue.name}** (${pocVenue.address}, Taula 1 · \`T1\`).`,
      `• Connexió Edge (\`${edgeConnection.gatewayName}\`): **${edgeConnection.connected ? 'Connectada en directe (' + (edgeConnection.protocol || 'HTTP') + ')' : 'En espera de paquets reals (mode demo suau actiu)'}**.`,
      `• Lectura actual: **${pocVenue.avgDba} dBA** (${pocVenue.avgAdc} ADC) · Vibració **${pocVenue.maxAccel} m/s²**.`
    ];
    if (h14) {
      lines.push(`• Històric real acumulat (14 dies): **${h14.bucketsCount} blocs de 5 min** (${h14.sampleCount} mostres reals, mitjana **${h14.avgDba} dBA**).`);
    }
    return lines.join('\n');
  }

  // Resum general per defecte
  return [
    `**Resum de Molins de Rei (${analytics.spainTimeNow}):**`,
    `• **${city.totalVenues} terrasses** actives · Mitjana ciutat: **${city.avgDba} dBA** · **${city.inAlertCount} en alerta** i **${city.inWarningCount} en avís**.`,
    `• Bar amb més soroll ara: **${analytics.topLoudestNow[0]?.name}** (${analytics.topLoudestNow[0]?.avgDba} dBA).`,
    `• Prototip PoC real: **${pocVenue?.name}** (${pocVenue?.avgDba} dBA).`,
    `\nPots preguntar-me coses com:\n- "Quin bar ha fet més soroll l'última setmana?"\n- "Quan acostuma a fer més soroll?"\n- "Quins bars estan en alerta ara?"\n- "Com està el Bar Garbí?"`
  ].join('\n');
}

function buildCompactContextForLlm(question, analytics, history) {
  const mentioned = findMentionedVenue(question, analytics.venuesIndex, history);
  return {
    generatedAtSpain: analytics.generatedAtSpain,
    spainTimeNow: analytics.spainTimeNow,
    city: analytics.city,
    thresholds: analytics.thresholds,
    customThresholdVenues: analytics.customThresholdVenues,
    edgeConnection: {
      connected: analytics.edgeConnection?.connected,
      protocol: analytics.edgeConnection?.protocol,
      packetsReceived: analytics.edgeConnection?.packetsReceived
    },
    pocVenue: analytics.pocVenue,
    mentionedVenue: mentioned,
    alertVenues: analytics.alertVenues.slice(0, 12),
    warningVenues: analytics.warningVenues.slice(0, 8),
    topLoudestNow: analytics.topLoudestNow.slice(0, 10),
    topAlertsToday: analytics.topAlertsToday.slice(0, 8),
    topDragToday: analytics.topDragToday.slice(0, 8),
    quietestBars: analytics.quietestBars.slice(0, 6),
    history7d: {
      hasRealData: analytics.history7d.hasRealData,
      totalBuckets: analytics.history7d.totalBuckets,
      totalSamples: analytics.history7d.totalSamples,
      venuesRanked: analytics.history7d.venuesRanked.slice(0, 10),
      peakHoursMadrid: analytics.history7d.peakHours,
      quietestHourMadrid: analytics.history7d.quietestHour,
      weekdaysRanked: analytics.history7d.weekdaysRanked
    },
    history14d: {
      hasRealData: analytics.history14d.hasRealData,
      totalBuckets: analytics.history14d.totalBuckets,
      totalSamples: analytics.history14d.totalSamples,
      venuesRanked: analytics.history14d.venuesRanked.slice(0, 10),
      peakHoursMadrid: analytics.history14d.peakHours
    }
  };
}

async function callFreeLlmIfConfigured(question, analytics, history = []) {
  const cfg = getActiveLlmConfig();
  if (cfg.provider === 'local' || !cfg.apiKey) return null;

  const compactData = buildCompactContextForLlm(question, analytics, history);
  const systemPrompt = [
    'Ets l’assistent tècnic municipal de QuietVenue a l’Ajuntament de Molins de Rei.',
    'Respon sempre en català (llevat que l’usuari et parli explícitament en un altre idioma), de forma clara, concisa i útil.',
    'REGLA CRÍTICA: Només pots afirmar xifres, noms de bars, hores (sempre en horari d’Espanya Europe/Madrid) i estats que apareguin al JSON de dades proporcionat. No inventis mai cap dada.',
    'Distingeix sempre amb transparència entre l’històric real de 7/14 dies (hardware_live) i l’estat actual en directe/simulat.',
    `DADES ACTUALS DEL SERVIDOR (JSON):\n${JSON.stringify(compactData)}`
  ].join('\n\n');

  const recentHistory = Array.isArray(history)
    ? history.slice(-6).filter((m) => m && typeof m.text === 'string')
    : [];

  if (cfg.provider === 'gemini') {
    const contents = [
      ...recentHistory.map((m) => ({
        role: m.role === 'user' ? 'user' : 'model',
        parts: [{ text: m.text }]
      })),
      { role: 'user', parts: [{ text: question }] }
    ];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { temperature: 0.2, maxOutputTokens: 500 }
      })
    });
    if (!resp.ok) {
      throw new Error(`Gemini HTTP ${resp.status}`);
    }
    const json = await resp.json();
    const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (text && text.trim()) {
      return { reply: text.trim(), mode: 'gemini', model: cfg.model };
    }
    return null;
  }

  if (cfg.provider === 'groq') {
    const messages = [
      { role: 'system', content: systemPrompt },
      ...recentHistory.map((m) => ({
        role: m.role === 'user' ? 'user' : 'assistant',
        content: m.text
      })),
      { role: 'user', content: question }
    ];
    const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`
      },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        model: cfg.model,
        messages,
        temperature: 0.2,
        max_tokens: 500
      })
    });
    if (!resp.ok) {
      throw new Error(`Groq HTTP ${resp.status}`);
    }
    const json = await resp.json();
    const text = json?.choices?.[0]?.message?.content;
    if (text && text.trim()) {
      return { reply: text.trim(), mode: 'groq', model: cfg.model };
    }
    return null;
  }

  return null;
}

function getAssistantStatus({ state, historyStore }) {
  const cfg = getActiveLlmConfig();
  const venuesWithData = Object.values(historyStore?.venues || {}).filter(
    (arr) => Array.isArray(arr) && arr.length > 0
  ).length;
  return {
    ok: true,
    mode: cfg.provider,
    model: cfg.model,
    costEur: 0,
    totalVenues: (state?.venues || []).length,
    venuesWithRealHistory: venuesWithData
  };
}

async function handleAssistantChat({ message, history, state, historyStore, computeVenueSummary, AI_SOUND_CLASSES }) {
  const question = String(message || '').trim();
  const analytics = buildAssistantAnalytics({ state, historyStore, computeVenueSummary, AI_SOUND_CLASSES });

  try {
    const llmRes = await callFreeLlmIfConfigured(question, analytics, history);
    if (llmRes) {
      return {
        ok: true,
        reply: llmRes.reply,
        mode: llmRes.mode,
        model: llmRes.model,
        generatedAtSpain: analytics.generatedAtSpain
      };
    }
  } catch (err) {
    console.warn('[ASSISTANT] Fallback a motor local 0 €:', err.message);
  }

  return {
    ok: true,
    reply: answerLocally(question, analytics, history),
    mode: 'local',
    model: 'QuietVenue Analytics Engine',
    generatedAtSpain: analytics.generatedAtSpain
  };
}

module.exports = {
  buildAssistantAnalytics,
  answerLocally,
  getAssistantStatus,
  handleAssistantChat
};
