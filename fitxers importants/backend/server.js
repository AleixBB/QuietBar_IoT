const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const net = require('net');
const aedes = require('aedes')();
const fs = require('fs');
const path = require('path');
const { getAssistantStatus, handleAssistantChat } = require('./assistant');

const madridDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Madrid',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});
const madridTimeFmt = new Intl.DateTimeFormat('ca-ES', {
  timeZone: 'Europe/Madrid',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});
const madridTimeSecFmt = new Intl.DateTimeFormat('ca-ES', {
  timeZone: 'Europe/Madrid',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
});

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE']
  }
});

const PORT = process.env.PORT || 4000;
const MQTT_PORT = process.env.MQTT_PORT || 1883;
const DB_DIR = path.join(__dirname, 'db');
const DB_FILE = path.join(DB_DIR, 'quietvenue_db.json');
const HISTORY_FILE = path.join(DB_DIR, 'quietvenue_history_14d.json');
const HISTORY_BUCKET_MS = 5 * 60 * 1000; // 5 minuts
const HISTORY_RETENTION_MS = 14 * 24 * 60 * 60 * 1000; // 14 dies
const HISTORY_MAX_BUCKETS = 4032; // 14 dies * 24 h * 12 blocs/h

// ============================================================================
// 1. CONVERSIÓ ADC <-> dBA i CLASSIFICACIÓ ( basat en Report 1 bo + main.c )
// ============================================================================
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

function dbaToAdc(dba) {
  const val = Number(dba) || 40;
  if (val <= 52) return Math.round(((val - 38) / 14) * 15);
  if (val <= 65) return Math.round(15 + ((val - 52) / 13) * 13);
  if (val <= 75) return Math.round(28 + ((val - 65) / 10) * 12);
  return Math.round(40 + ((val - 75) / 18) * 110);
}

const AI_SOUND_CLASSES = ['Veu', 'Soroll de cadires', 'Trànsit', 'Música'];

function classifySoundAI(soundAdc, accelMs2, cause, table, venue, overrideClass = null) {
  if (overrideClass && AI_SOUND_CLASSES.includes(overrideClass)) {
    return { aiSoundClass: overrideClass, aiConfidence: 95 };
  }
  if (table && table.manualSoundClass && AI_SOUND_CLASSES.includes(table.manualSoundClass)) {
    return { aiSoundClass: table.manualSoundClass, aiConfidence: 95 };
  }
  const accel = Number(accelMs2 || 0);
  if (cause === 'drag' || cause === 'impact' || accel >= 1.5) {
    return { aiSoundClass: 'Soroll de cadires', aiConfidence: 95 };
  }
  if (cause === 'traffic') {
    return { aiSoundClass: 'Trànsit', aiConfidence: 93 };
  }
  if (cause === 'music') {
    return { aiSoundClass: 'Música', aiConfidence: 94 };
  }
  if (table && table.defaultSoundClass && AI_SOUND_CLASSES.includes(table.defaultSoundClass)) {
    const conf = table.defaultSoundClass === 'Veu' ? 94 : table.defaultSoundClass === 'Música' ? 93 : 92;
    return { aiSoundClass: table.defaultSoundClass, aiConfidence: conf };
  }
  if (venue && venue.defaultSoundClass && AI_SOUND_CLASSES.includes(venue.defaultSoundClass)) {
    return { aiSoundClass: venue.defaultSoundClass, aiConfidence: 93 };
  }
  return { aiSoundClass: 'Veu', aiConfidence: Number(soundAdc) >= 28 ? 94 : 92 };
}

// ============================================================================
// 2. ESTAT INICIAL I BASE DE DADES PERSISTENT (SQLite/JSON Time-Series Store)
// ============================================================================
const defaultThresholds = {
  soundWarningAdc: 28,          // Activa mode AVÍS (Ambre)
  soundAlertAdc: 40,            // SOUND_THRESHOLD_ADC = 40 a main.c -> Activa ALERTA (Vermell)
  soundWarningDba: 65.0,        // Equivalent municipal dBA Avís
  soundAlertDba: 75.0,          // Equivalent municipal dBA Alerta
  motionWarningMs2: 1.2,        // Vibració lleu a la taula
  motionAlertMs2: 2.1,          // MOTION_THRESHOLD_MS2 = 2.1f a main.c -> Arrossegament / Impacte
  normalIntervalMs: 3000,       // NORMAL_INTERVAL_MS = 3000 a main.c
  alertIntervalMs: 500,         // ALERT_INTERVAL_MS = 500 a main.c
  quietTimeRequiredMs: 5000,    // QUIET_TIME_REQUIRED_MS = 5000 a main.c
  schedulePreset: 'evening',
  updatedAt: new Date().toISOString(),
  updatedBy: 'Ajuntament de Molins de Rei (Configuració Inicial PoC)'
};

const VENUES_CATALOG_VERSION = 'molins-real-excel-2026-11-23-v1';
const realVenuesCatalog = require('./data/realVenuesMolins.json');
const ZONE_COLORS = ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#06b6d4'];

function buildInitialVenues() {
  const nowIso = new Date().toISOString();
  return realVenuesCatalog.map((item, idx) => {
    if (item.isPoCVenue || item.id === 'ven-001') {
      return {
        id: 'ven-001',
        name: item.name,
        address: item.address,
        district: item.district,
        licenseType: item.licenseType,
        capacity: item.capacity,
        lat: item.lat,
        lng: item.lng,
        isPoCVenue: true,
        gatewayId: 'Arduino-UNO-Q-4GB-01',
        licenseMaxTables: item.licenseMaxTables || 9,
        activityProfile: 'poc',
        customThresholds: null,
        defaultSoundClass: item.defaultSoundClass || 'Veu',
        manualSoundClass: null,
        zones: [
          { id: 'zone-terrace-north', name: 'Terrassa Nord (Vora Carrer)', color: '#3b82f6', x: 3, y: 5, w: 60, h: 44 },
          { id: 'zone-terrace-south', name: 'Terrassa Sud (Pèrgola)', color: '#10b981', x: 3, y: 53, w: 60, h: 42 },
          { id: 'zone-indoor', name: 'Interior & Barra', color: '#8b5cf6', x: 66, y: 5, w: 31, h: 90 }
        ],
        tables: [
          {
            id: 'T1',
            name: 'Taula 1 (PoC Real)',
            sensorId: 'nRF52840-BLE-01',
            isPhysicalPoC: true,
            zoneId: 'zone-terrace-north',
            x: 18,
            y: 25,
            seats: 4,
            soundAdc: 14,
            dBA: adcToDba(14),
            peakAdc: 19,
            peakDba: adcToDba(19),
            accelMs2: 0.08,
            status: 'normal',
            cause: 'normal',
            causeLabel: 'Calma ambiental',
            defaultSoundClass: 'Veu',
            aiSoundClass: 'Veu',
            aiConfidence: 94,
            inAlertMode: false,
            currentIntervalMs: 3000,
            quietTimeMs: 0,
            battery: 96,
            lastUpdate: nowIso,
            source: 'simulator'
          },
          {
            id: 'T2',
            name: 'Taula 2',
            sensorId: 'QB-NODE-02',
            isPhysicalPoC: false,
            zoneId: 'zone-terrace-north',
            x: 45,
            y: 25,
            seats: 4,
            soundAdc: 21,
            dBA: adcToDba(21),
            peakAdc: 26,
            peakDba: adcToDba(26),
            accelMs2: 0.12,
            status: 'normal',
            cause: 'normal',
            causeLabel: 'Conversa moderada',
            defaultSoundClass: 'Veu',
            aiSoundClass: 'Veu',
            aiConfidence: 94,
            inAlertMode: false,
            currentIntervalMs: 3000,
            quietTimeMs: 0,
            battery: 89,
            lastUpdate: nowIso,
            source: 'simulator'
          },
          {
            id: 'T3',
            name: 'Taula 3',
            sensorId: 'QB-NODE-03',
            isPhysicalPoC: false,
            zoneId: 'zone-terrace-north',
            x: 32,
            y: 38,
            seats: 6,
            soundAdc: 31,
            dBA: adcToDba(31),
            peakAdc: 37,
            peakDba: adcToDba(37),
            accelMs2: 0.25,
            status: 'warning',
            cause: 'chatter',
            causeLabel: 'Grup parlant alt',
            defaultSoundClass: 'Veu',
            aiSoundClass: 'Veu',
            aiConfidence: 95,
            inAlertMode: false,
            currentIntervalMs: 3000,
            quietTimeMs: 0,
            battery: 92,
            lastUpdate: nowIso,
            source: 'simulator'
          },
          {
            id: 'T4',
            name: 'Taula 4',
            sensorId: 'QB-NODE-04',
            isPhysicalPoC: false,
            zoneId: 'zone-terrace-south',
            x: 18,
            y: 72,
            seats: 4,
            soundAdc: 16,
            dBA: adcToDba(16),
            peakAdc: 20,
            peakDba: adcToDba(20),
            accelMs2: 0.05,
            status: 'normal',
            cause: 'normal',
            causeLabel: 'Calma ambiental',
            defaultSoundClass: 'Trànsit',
            aiSoundClass: 'Trànsit',
            aiConfidence: 92,
            inAlertMode: false,
            currentIntervalMs: 3000,
            quietTimeMs: 0,
            battery: 64,
            lastUpdate: nowIso,
            source: 'simulator'
          },
          {
            id: 'T5',
            name: 'Taula 5',
            sensorId: 'QB-NODE-05',
            isPhysicalPoC: false,
            zoneId: 'zone-terrace-south',
            x: 45,
            y: 72,
            seats: 4,
            soundAdc: 19,
            dBA: adcToDba(19),
            peakAdc: 24,
            peakDba: adcToDba(24),
            accelMs2: 0.10,
            status: 'normal',
            cause: 'normal',
            causeLabel: 'Calma ambiental',
            defaultSoundClass: 'Veu',
            aiSoundClass: 'Veu',
            aiConfidence: 93,
            inAlertMode: false,
            currentIntervalMs: 3000,
            quietTimeMs: 0,
            battery: 91,
            lastUpdate: nowIso,
            source: 'simulator'
          },
          {
            id: 'T6',
            name: 'Taula 6 (Interior)',
            sensorId: 'QB-NODE-06',
            isPhysicalPoC: false,
            zoneId: 'zone-indoor',
            x: 81,
            y: 28,
            seats: 4,
            soundAdc: 24,
            dBA: adcToDba(24),
            peakAdc: 29,
            peakDba: adcToDba(29),
            accelMs2: 0.09,
            status: 'normal',
            cause: 'normal',
            causeLabel: 'Soroll interior normal',
            defaultSoundClass: 'Música',
            aiSoundClass: 'Música',
            aiConfidence: 94,
            inAlertMode: false,
            currentIntervalMs: 3000,
            quietTimeMs: 0,
            battery: 98,
            lastUpdate: nowIso,
            source: 'simulator'
          },
          {
            id: 'T7',
            name: 'Taula 7 (Barra)',
            sensorId: 'QB-NODE-07',
            isPhysicalPoC: false,
            zoneId: 'zone-indoor',
            x: 81,
            y: 68,
            seats: 6,
            soundAdc: 22,
            dBA: adcToDba(22),
            peakAdc: 27,
            peakDba: adcToDba(27),
            accelMs2: 0.14,
            status: 'normal',
            cause: 'normal',
            causeLabel: 'Soroll interior normal',
            defaultSoundClass: 'Veu',
            aiSoundClass: 'Veu',
            aiConfidence: 93,
            inAlertMode: false,
            currentIntervalMs: 3000,
            quietTimeMs: 0,
            battery: 87,
            lastUpdate: nowIso,
            source: 'simulator'
          }
        ],
        alertsToday: 3,
        dragEventsToday: 1,
        chatterEventsToday: 2,
        complianceScore: 94
      };
    }

    const prefix = `V${idx + 1}`;
    const prof = item.activityProfile || 'calm';
    const defCls = item.defaultSoundClass || 'Veu';
    const makeTable = (tIdx, isSecondary = false) => {
      let soundAdc = 15 + ((idx * 3 + tIdx * 2) % 9);
      let accelMs2 = Number((0.06 + ((idx + tIdx) % 7) * 0.02).toFixed(2));
      let status = 'normal';
      let cause = 'normal';
      let causeLabel =
        defCls === 'Trànsit'
          ? 'Trànsit de fons'
          : defCls === 'Música'
          ? 'Fil musical suau'
          : 'Calma ambiental';
      let inAlertMode = false;

      if (prof === 'lively' && !isSecondary) {
        soundAdc = 42 + (idx % 7);
        accelMs2 = idx % 2 === 1 ? 2.32 : 0.36;
        status = 'alert';
        cause = idx % 2 === 1 ? 'drag' : 'chatter';
        causeLabel = idx % 2 === 1 ? 'Arrossegament de cadires' : 'Conversa molt elevada';
        inAlertMode = true;
      } else if (prof === 'moderate' || (prof === 'lively' && isSecondary)) {
        soundAdc = 29 + (idx % 6);
        accelMs2 = 0.22;
        status = 'warning';
        cause = 'chatter';
        causeLabel = 'Conversa elevada';
      }

      const aiCls = cause === 'drag' ? 'Soroll de cadires' : defCls;
      return {
        id: `${prefix}-T${tIdx}`,
        name: `Taula ${tIdx}`,
        sensorId: `${prefix}-N${tIdx}`,
        isPhysicalPoC: false,
        zoneId: 'z1',
        x: (item.licenseMaxTables || 0) >= 9 ? (tIdx === 1 ? 32 : 68) : 50,
        y: 50,
        seats: 4,
        soundAdc,
        dBA: adcToDba(soundAdc),
        peakAdc: soundAdc + 6,
        peakDba: adcToDba(soundAdc + 6),
        accelMs2,
        status,
        cause,
        causeLabel,
        defaultSoundClass: defCls,
        aiSoundClass: aiCls,
        aiConfidence: 94,
        inAlertMode,
        currentIntervalMs: inAlertMode ? 500 : 3000,
        quietTimeMs: 0,
        battery: 78 + ((idx * 5 + tIdx * 3) % 21),
        lastUpdate: nowIso,
        source: 'simulator'
      };
    };

    const tables = [makeTable(1, false)];
    if ((item.licenseMaxTables || 0) >= 9) {
      tables.push(makeTable(2, true));
    }

    const alertsToday =
      prof === 'lively' ? 14 + (idx % 5) : prof === 'moderate' ? 5 + (idx % 4) : idx % 3;
    const dragEventsToday =
      prof === 'lively' ? 4 + (idx % 4) : prof === 'moderate' ? 1 + (idx % 3) : 0;
    const chatterEventsToday = Math.max(0, alertsToday - dragEventsToday);
    const complianceScore =
      prof === 'lively' ? 72 + (idx % 8) : prof === 'moderate' ? 84 + (idx % 6) : 95 + (idx % 5);

    return {
      id: item.id,
      name: item.name,
      address: item.address,
      district: item.district,
      licenseType: item.licenseType,
      capacity: item.capacity,
      lat: item.lat,
      lng: item.lng,
      isPoCVenue: false,
      gatewayId: `GW-MOL-${String(idx + 1).padStart(3, '0')}`,
      licenseMaxTables: item.licenseMaxTables || 6,
      activityProfile: prof,
      customThresholds: null,
      defaultSoundClass: defCls,
      manualSoundClass: null,
      zones: [
        {
          id: 'z1',
          name: `Terrassa ${item.district}`,
          color: ZONE_COLORS[idx % ZONE_COLORS.length],
          x: 5,
          y: 5,
          w: 90,
          h: 90
        }
      ],
      tables,
      alertsToday,
      dragEventsToday,
      chatterEventsToday,
      complianceScore
    };
  });
}

const initialVenues = buildInitialVenues();

function buildInitialSampleAlerts(venuesList) {
  const pocVenue = venuesList[0];
  const livelyVenue = venuesList.find((v) => v.activityProfile === 'lively') || venuesList[1] || pocVenue;
  const livelyTable = livelyVenue.tables[0];
  const pocWarnTable = pocVenue.tables[2] || pocVenue.tables[0];
  return [
    {
      id: 'alt-init-1',
      venueId: livelyVenue.id,
      venueName: livelyVenue.name,
      tableId: livelyTable.id,
      tableName: livelyTable.name,
      zoneName: livelyVenue.zones[0]?.name || 'Terrassa',
      level: 'alert',
      cause: 'drag',
      causeLabel: 'Arrossegament de cadires + Soroll alt',
      soundAdc: livelyTable.soundAdc,
      dBA: livelyTable.dBA,
      accelMs2: livelyTable.accelMs2,
      timestamp: new Date(Date.now() - 180000).toISOString(),
      acknowledged: false,
      source: 'simulator'
    },
    {
      id: 'alt-init-2',
      venueId: pocVenue.id,
      venueName: pocVenue.name,
      tableId: pocWarnTable.id,
      tableName: pocWarnTable.name,
      zoneName: pocVenue.zones[0]?.name || 'Terrassa Nord (Vora Carrer)',
      level: 'warning',
      cause: 'chatter',
      causeLabel: 'Soroll acústic creixent (Avís)',
      soundAdc: pocWarnTable.soundAdc,
      dBA: pocWarnTable.dBA,
      accelMs2: pocWarnTable.accelMs2,
      timestamp: new Date(Date.now() - 90000).toISOString(),
      acknowledged: false,
      source: 'simulator'
    }
  ];
}

function createDefaultState() {
  const venues = JSON.parse(JSON.stringify(initialVenues));
  const s = {
    dbMetadata: {
      engine: 'QuietVenue Cloud Persistent Time-Series Store (JSON/SQLite)',
      venuesCatalogVersion: VENUES_CATALOG_VERSION,
      createdAt: new Date().toISOString(),
      lastSavedAt: new Date().toISOString(),
      totalWrites: 1
    },
    thresholds: { ...defaultThresholds },
    venues,
    pocTelemetryHistory: [],
    alertsLog: buildInitialSampleAlerts(venues),
    edgeConnection: {
      connected: false,
      lastPacketAt: null,
      protocol: null,
      gatewayName: 'Arduino UNO Q 4GB',
      peripheralName: 'QuietBar Accel (nRF52840-DK)',
      packetsReceived: 0,
      demoSimulationActive: true
    }
  };

  const nowMs = Date.now();
  for (let i = 24; i >= 0; i--) {
    const sampleAdc = 14 + Math.round(Math.sin(i * 0.4) * 6 + Math.random() * 5);
    const sampleAccel = Number((0.06 + Math.random() * 0.12).toFixed(2));
    const sampleDate = new Date(nowMs - i * 3000);
    s.pocTelemetryHistory.push({
      timestamp: sampleDate.toISOString(),
      timeLabel: madridTimeSecFmt.format(sampleDate),
      soundAdc: sampleAdc,
      dBA: adcToDba(sampleAdc),
      accelMs2: sampleAccel,
      status: 'normal',
      cause: 'normal',
      inAlertMode: false
    });
  }
  return s;
}

// Carreguem o inicialitzem la Base de Dades persistent al disc
if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

let state;
if (fs.existsSync(DB_FILE)) {
  try {
    state = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    console.log(`[DB] Base de dades carregada des de ${DB_FILE}`);
  } catch (err) {
    console.warn('[DB] Error llegint DB existent, creant de nova:', err.message);
    state = createDefaultState();
  }
} else {
  state = createDefaultState();
}

function normalizeState() {
  if (!state || !Array.isArray(state.venues)) {
    state = createDefaultState();
    return;
  }

  const hasLegacySampleName = state.venues.some(
    (v) => v && typeof v.name === 'string' && v.name.includes('El Pati')
  );
  const needsCatalogMigration =
    !state.dbMetadata ||
    state.dbMetadata.venuesCatalogVersion !== VENUES_CATALOG_VERSION ||
    hasLegacySampleName;

  if (needsCatalogMigration) {
    const oldPoc = state.venues.find((v) => v.id === 'ven-001');
    const oldT1 = oldPoc?.tables?.find((t) => t.id === 'T1');
    const freshVenues = JSON.parse(JSON.stringify(initialVenues));

    if (oldPoc?.customThresholds) {
      freshVenues[0].customThresholds = oldPoc.customThresholds;
    }
    if (oldT1 && oldT1.source === 'hardware_live' && freshVenues[0]?.tables?.[0]) {
      freshVenues[0].tables[0] = {
        ...freshVenues[0].tables[0],
        soundAdc: oldT1.soundAdc,
        dBA: oldT1.dBA,
        peakAdc: oldT1.peakAdc,
        peakDba: oldT1.peakDba,
        accelMs2: oldT1.accelMs2,
        status: oldT1.status,
        cause: oldT1.cause,
        causeLabel: oldT1.causeLabel,
        aiSoundClass: oldT1.aiSoundClass,
        aiConfidence: oldT1.aiConfidence,
        inAlertMode: oldT1.inAlertMode,
        quietTimeMs: oldT1.quietTimeMs,
        currentIntervalMs: oldT1.currentIntervalMs,
        battery: oldT1.battery,
        lastUpdate: oldT1.lastUpdate,
        source: oldT1.source
      };
    }

    state.venues = freshVenues;

    const preservedHardwareAlerts = Array.isArray(state.alertsLog)
      ? state.alertsLog
          .filter((a) => a && a.source === 'hardware_live')
          .map((a) => (a.venueId === 'ven-001' ? { ...a, venueName: freshVenues[0].name } : a))
      : [];
    state.alertsLog =
      preservedHardwareAlerts.length > 0
        ? preservedHardwareAlerts
        : buildInitialSampleAlerts(freshVenues);

    state.dbMetadata = {
      ...(state.dbMetadata || {}),
      venuesCatalogVersion: VENUES_CATALOG_VERSION
    };
    recalculateAllVenues();
    console.log(`[DB] Catàleg migrat a ${freshVenues.length} bars reals (${VENUES_CATALOG_VERSION})`);
  }

  state.venues.forEach((venue) => {
    const templateVenue = initialVenues.find((iv) => iv.id === venue.id);
    if (!venue.defaultSoundClass) {
      venue.defaultSoundClass = templateVenue ? templateVenue.defaultSoundClass : 'Veu';
    }
    if (!venue.activityProfile) {
      venue.activityProfile = templateVenue ? templateVenue.activityProfile : 'calm';
    }
    if (venue.manualSoundClass === undefined) {
      venue.manualSoundClass = null;
    }
    (venue.tables || []).forEach((table, idx) => {
      const templateTable = templateVenue?.tables.find((it) => it.id === table.id);
      if (!table.defaultSoundClass) {
        table.defaultSoundClass = templateTable ? templateTable.defaultSoundClass : venue.defaultSoundClass;
      }
      if (table.battery === undefined || table.battery === null) {
        table.battery = templateTable ? templateTable.battery : Math.max(70, 96 - idx * 3);
      }
      if (!table.aiSoundClass || !AI_SOUND_CLASSES.includes(table.aiSoundClass)) {
        const cls = classifySoundAI(table.soundAdc, table.accelMs2, table.cause, table, venue);
        table.aiSoundClass = cls.aiSoundClass;
        table.aiConfidence = cls.aiConfidence;
      }
      if (!table.aiConfidence) {
        table.aiConfidence = 94;
      }
    });
  });

  if (Array.isArray(state.pocTelemetryHistory)) {
    state.pocTelemetryHistory.forEach((pt) => {
      if (pt && pt.timestamp) {
        const dt = new Date(pt.timestamp);
        if (!Number.isNaN(dt.getTime())) {
          pt.timeLabel = madridTimeSecFmt.format(dt);
        }
      }
    });
  }
}

normalizeState();

function saveDatabase() {
  try {
    if (!state.dbMetadata) {
      state.dbMetadata = {
        engine: 'QuietVenue Cloud Persistent Time-Series Store',
        createdAt: new Date().toISOString(),
        totalWrites: 0
      };
    }
    state.dbMetadata.lastSavedAt = new Date().toISOString();
    state.dbMetadata.totalWrites = (state.dbMetadata.totalWrites || 0) + 1;
    fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.error('[DB] Error desant base de dades:', err.message);
  }
}

// Guardem un cop a l'inici
saveDatabase();

// ============================================================================
// 2B. HISTÒRIC DE 14 DIES DE DADES REALS (Opció A: blocs de 5 minuts en fitxer separat)
// ============================================================================
function createDefaultHistoryStore() {
  return {
    version: 1,
    bucketMinutes: 5,
    retentionDays: 14,
    venues: {}
  };
}

let historyStore = createDefaultHistoryStore();
if (fs.existsSync(HISTORY_FILE)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.venues) {
      Object.values(parsed.venues).forEach((arr) => {
        if (!Array.isArray(arr)) return;
        arr.forEach((b) => {
          if (b && Number.isFinite(Number(b.bucketStartMs))) {
            const dt = new Date(Number(b.bucketStartMs));
            b.dateKey = madridDateFmt.format(dt);
            b.timeLabel = madridTimeFmt.format(dt);
          }
        });
      });
      historyStore = {
        version: 1,
        bucketMinutes: 5,
        retentionDays: 14,
        venues: parsed.venues
      };
      console.log(`[HISTORY] Històric de 14 dies carregat des de ${HISTORY_FILE}`);
    }
  } catch (err) {
    console.warn('[HISTORY] Error llegint històric existent, reiniciant:', err.message);
    historyStore = createDefaultHistoryStore();
  }
}

let historySaveTimer = null;
function saveHistoryDatabaseNow() {
  try {
    if (!fs.existsSync(DB_DIR)) {
      fs.mkdirSync(DB_DIR, { recursive: true });
    }
    const tmpFile = `${HISTORY_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(historyStore), 'utf8');
    fs.renameSync(tmpFile, HISTORY_FILE);
  } catch (err) {
    console.error('[HISTORY] Error desant històric de 14 dies:', err.message);
  }
}

function scheduleHistorySave(immediate = false) {
  if (immediate) {
    if (historySaveTimer) {
      clearTimeout(historySaveTimer);
      historySaveTimer = null;
    }
    saveHistoryDatabaseNow();
    return;
  }
  if (!historySaveTimer) {
    historySaveTimer = setTimeout(() => {
      historySaveTimer = null;
      saveHistoryDatabaseNow();
    }, 1500);
  }
}

function pruneVenueHistory(venueId, nowMs = Date.now()) {
  if (!Array.isArray(historyStore.venues[venueId])) {
    historyStore.venues[venueId] = [];
  }
  const arr = historyStore.venues[venueId];
  const cutoff = nowMs - HISTORY_RETENTION_MS;
  let filtered = arr.filter((b) => b && Number(b.bucketStartMs) >= cutoff);
  if (filtered.length > HISTORY_MAX_BUCKETS) {
    filtered = filtered.slice(-HISTORY_MAX_BUCKETS);
  }
  historyStore.venues[venueId] = filtered;
  return filtered;
}

function recordRealHistory5m(venue, table, now = new Date()) {
  const nowMs = now.getTime();
  const bucketStartMs = Math.floor(nowMs / HISTORY_BUCKET_MS) * HISTORY_BUCKET_MS;
  const buckets = pruneVenueHistory(venue.id, nowMs);

  let bucket = buckets.length > 0 && buckets[buckets.length - 1].bucketStartMs === bucketStartMs
    ? buckets[buckets.length - 1]
    : buckets.find((b) => b.bucketStartMs === bucketStartMs);

  const isNewBucket = !bucket;
  const aiClass = AI_SOUND_CLASSES.includes(table.aiSoundClass) ? table.aiSoundClass : 'Veu';

  if (!bucket) {
    bucket = {
      bucketStartMs,
      timestamp: new Date(bucketStartMs).toISOString(),
      dateKey: madridDateFmt.format(new Date(bucketStartMs)),
      timeLabel: madridTimeFmt.format(new Date(bucketStartMs)),
      sampleCount: 0,
      sumSoundAdc: 0,
      sumDba: 0,
      sumAccelMs2: 0,
      avgSoundAdc: 0,
      avgDba: 0,
      avgAccelMs2: 0,
      maxSoundAdc: 0,
      maxDba: 0,
      maxAccelMs2: 0,
      aiCounts: {
        'Veu': 0,
        'Soroll de cadires': 0,
        'Trànsit': 0,
        'Música': 0
      },
      dominantAiClass: aiClass
    };
    buckets.push(bucket);
    buckets.sort((a, b) => a.bucketStartMs - b.bucketStartMs);
    if (buckets.length > HISTORY_MAX_BUCKETS) {
      buckets.splice(0, buckets.length - HISTORY_MAX_BUCKETS);
    }
  }

  bucket.sampleCount += 1;
  bucket.sumSoundAdc += Number(table.soundAdc || 0);
  bucket.sumDba += Number(table.dBA || 0);
  bucket.sumAccelMs2 += Number(table.accelMs2 || 0);

  bucket.avgSoundAdc = Number((bucket.sumSoundAdc / bucket.sampleCount).toFixed(1));
  bucket.avgDba = Number((bucket.sumDba / bucket.sampleCount).toFixed(1));
  bucket.avgAccelMs2 = Number((bucket.sumAccelMs2 / bucket.sampleCount).toFixed(2));

  bucket.maxSoundAdc = Math.max(bucket.maxSoundAdc || 0, Number(table.soundAdc || 0));
  bucket.maxDba = Math.max(bucket.maxDba || 0, Number(table.dBA || 0));
  bucket.maxAccelMs2 = Math.max(bucket.maxAccelMs2 || 0, Number(table.accelMs2 || 0));

  if (!bucket.aiCounts) {
    bucket.aiCounts = { 'Veu': 0, 'Soroll de cadires': 0, 'Trànsit': 0, 'Música': 0 };
  }
  bucket.aiCounts[aiClass] = (bucket.aiCounts[aiClass] || 0) + 1;

  let bestClass = aiClass;
  let bestCount = -1;
  AI_SOUND_CLASSES.forEach((cls) => {
    const cnt = bucket.aiCounts[cls] || 0;
    if (cnt > bestCount) {
      bestCount = cnt;
      bestClass = cls;
    }
  });
  bucket.dominantAiClass = bestClass;

  scheduleHistorySave(isNewBucket);
  io.emit('history:updated', { venueId: venue.id, bucket });
  return bucket;
}

// ============================================================================
// 3. AVALUACIÓ DE LLINDARS (Lògica idèntica a main.c + regles de l'Ajuntament)
// ============================================================================
function getEffectiveThresholds(venue) {
  if (venue && venue.customThresholds) {
    return { ...state.thresholds, ...venue.customThresholds };
  }
  return state.thresholds;
}

function evaluateReading(soundAdc, accelMs2, prevTable, thresholds, dtMs = 1000) {
  const dBA = adcToDba(soundAdc);
  const isMotionAlert = accelMs2 >= thresholds.motionAlertMs2;
  const isMotionWarning = accelMs2 >= thresholds.motionWarningMs2 && !isMotionAlert;
  const isSoundAlert = soundAdc >= thresholds.soundAlertAdc;
  const isSoundWarning = soundAdc >= thresholds.soundWarningAdc && !isSoundAlert;

  let status = 'normal';
  let cause = 'normal';
  let causeLabel = 'Calma ambiental';

  if (isMotionAlert && (isSoundAlert || isSoundWarning)) {
    status = 'alert';
    cause = 'drag';
    causeLabel = 'Arrossegament de taula/cadira detectat';
  } else if (isMotionAlert) {
    status = 'alert';
    cause = 'impact';
    causeLabel = 'Vibració / Impacte estructural a la taula';
  } else if (isSoundAlert) {
    status = 'alert';
    cause = 'chatter';
    causeLabel = 'Soroll acústic excessiu (Veu / Ambient)';
  } else if (isMotionWarning || isSoundWarning) {
    status = 'warning';
    cause = isMotionWarning ? 'impact' : 'chatter';
    causeLabel = isMotionWarning
      ? 'Vibració moderada a la taula (Avís)'
      : 'Soroll en augment — Avís preventiu';
  }

  let inAlertMode = prevTable ? Boolean(prevTable.inAlertMode) : false;
  let quietTimeMs = prevTable ? Number(prevTable.quietTimeMs || 0) : 0;

  if (status === 'alert') {
    inAlertMode = true;
    quietTimeMs = 0;
  } else if (dtMs === 0) {
    inAlertMode = false;
    quietTimeMs = 0;
  } else if (inAlertMode) {
    quietTimeMs += dtMs;
    if (quietTimeMs >= thresholds.quietTimeRequiredMs) {
      inAlertMode = false;
      quietTimeMs = 0;
    }
  }

  const currentIntervalMs = inAlertMode ? thresholds.alertIntervalMs : thresholds.normalIntervalMs;

  return {
    dBA,
    status,
    cause,
    causeLabel,
    inAlertMode,
    quietTimeMs,
    currentIntervalMs
  };
}

function recalculateAllVenues() {
  state.venues.forEach((venue) => {
    const thresholds = getEffectiveThresholds(venue);
    venue.tables.forEach((table) => {
      if (table.source !== 'hardware_live') {
        if (table.soundAdc > 50) table.soundAdc = 46;
        if (table.accelMs2 > 2.45) table.accelMs2 = 2.35;
      }
      const evalRes = evaluateReading(table.soundAdc, table.accelMs2, table, thresholds, 0);
      table.dBA = evalRes.dBA;
      table.status = evalRes.status;
      table.cause = evalRes.cause;
      table.causeLabel = evalRes.causeLabel;
      const cls = classifySoundAI(table.soundAdc, table.accelMs2, evalRes.cause, table, venue);
      table.aiSoundClass = cls.aiSoundClass;
      table.aiConfidence = cls.aiConfidence;
      table.inAlertMode = evalRes.inAlertMode;
      table.currentIntervalMs = evalRes.currentIntervalMs;
    });
  });
}

// ============================================================================
// 4. PROCESSAMENT DE TELEMETRIA EN TEMPS REAL (des d'Arduino UNO Q o Simulador)
// ============================================================================
let lastPoCAlertLoggedAt = 0;

function processIncomingTelemetry(payload, protocol = 'HTTP') {
  const venueId = payload.venueId || 'ven-001';
  const tableId = payload.tableId || 'T1';
  const isRealHardware = payload.source === 'hardware_live';

  const venue = state.venues.find((v) => v.id === venueId) || state.venues[0];
  const table = venue.tables.find((t) => t.id === tableId) || venue.tables[0];
  const thresholds = getEffectiveThresholds(venue);

  let soundAdc = payload.soundAdc ?? payload.sound_val ?? payload.sound_level_val;
  if (soundAdc === undefined && payload.dBA !== undefined) {
    soundAdc = dbaToAdc(payload.dBA);
  }
  soundAdc = Math.max(0, Math.min(4095, Math.round(Number(soundAdc) || 0)));

  let accelMs2 = payload.accelMs2 ?? payload.accel_ms2 ?? payload.vibration;
  if (accelMs2 === undefined && payload.raw_accel !== undefined) {
    accelMs2 = Number(payload.raw_accel) / 100.0;
  }
  accelMs2 = Math.max(0, Number(Number(accelMs2 || 0).toFixed(2)));

  const now = new Date();
  const prevUpdateMs = table.lastUpdate ? new Date(table.lastUpdate).getTime() : now.getTime() - 1000;
  const dtMs = Math.max(200, Math.min(10000, now.getTime() - prevUpdateMs));

  const prevStatus = table.status;
  const evalRes = evaluateReading(soundAdc, accelMs2, table, thresholds, dtMs);

  let effectiveCause = evalRes.cause;
  let effectiveCauseLabel = evalRes.causeLabel;
  if (payload.cause === 'traffic') {
    effectiveCause = 'traffic';
    effectiveCauseLabel = 'Soroll de trànsit rodat elevat';
  } else if (payload.cause === 'music') {
    effectiveCause = 'music';
    effectiveCauseLabel = 'Música ambiental o altaveus elevats';
  }

  const overrideAiClass = payload.aiSoundClass && AI_SOUND_CLASSES.includes(payload.aiSoundClass)
    ? payload.aiSoundClass
    : null;
  const cls = classifySoundAI(soundAdc, accelMs2, effectiveCause, table, venue, overrideAiClass);

  table.soundAdc = soundAdc;
  table.dBA = evalRes.dBA;
  table.peakAdc = Math.max(table.peakAdc || 0, soundAdc);
  table.peakDba = Math.max(table.peakDba || 0, evalRes.dBA);
  table.accelMs2 = accelMs2;
  table.status = evalRes.status;
  table.cause = effectiveCause;
  table.causeLabel = effectiveCauseLabel;
  table.aiSoundClass = cls.aiSoundClass;
  table.aiConfidence = cls.aiConfidence;
  table.inAlertMode = evalRes.inAlertMode;
  table.quietTimeMs = evalRes.quietTimeMs;
  table.currentIntervalMs = evalRes.currentIntervalMs;
  table.lastUpdate = now.toISOString();
  if (payload.battery !== undefined) {
    table.battery = Number(payload.battery);
  }

  if (isRealHardware) {
    table.source = 'hardware_live';
    state.edgeConnection.connected = true;
    state.edgeConnection.lastPacketAt = now.toISOString();
    state.edgeConnection.protocol = protocol;
    state.edgeConnection.packetsReceived += 1;
    state.edgeConnection.demoSimulationActive = false;
  } else {
    table.source = 'simulator';
  }

  if (venue.id === 'ven-001' && table.id === 'T1') {
    const point = {
      timestamp: now.toISOString(),
      timeLabel: madridTimeSecFmt.format(now),
      soundAdc: table.soundAdc,
      dBA: table.dBA,
      accelMs2: table.accelMs2,
      status: table.status,
      cause: table.cause,
      causeLabel: table.causeLabel,
      aiSoundClass: table.aiSoundClass,
      inAlertMode: table.inAlertMode,
      source: table.source
    };
    state.pocTelemetryHistory.push(point);
    if (state.pocTelemetryHistory.length > 60) {
      state.pocTelemetryHistory.shift();
    }
  }

  if (
    (evalRes.status === 'alert' || (evalRes.status === 'warning' && prevStatus === 'normal')) &&
    now.getTime() - lastPoCAlertLoggedAt > 6000
  ) {
    lastPoCAlertLoggedAt = now.getTime();
    const zoneObj = venue.zones.find((z) => z.id === table.zoneId);
    const newAlert = {
      id: `alt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      venueId: venue.id,
      venueName: venue.name,
      tableId: table.id,
      tableName: table.name,
      zoneName: zoneObj ? zoneObj.name : 'Terrassa',
      level: evalRes.status,
      cause: effectiveCause,
      causeLabel: effectiveCauseLabel,
      aiSoundClass: table.aiSoundClass,
      soundAdc: table.soundAdc,
      dBA: table.dBA,
      accelMs2: table.accelMs2,
      timestamp: now.toISOString(),
      acknowledged: false,
      source: table.source
    };
    state.alertsLog.unshift(newAlert);
    if (state.alertsLog.length > 50) {
      state.alertsLog.pop();
    }

    if (evalRes.status === 'alert') {
      venue.alertsToday += 1;
      if (effectiveCause === 'drag' || effectiveCause === 'impact') {
        venue.dragEventsToday += 1;
      } else {
        venue.chatterEventsToday += 1;
      }
      venue.complianceScore = Math.max(40, venue.complianceScore - 1);
    }

    saveDatabase();
    io.emit('alert:new', newAlert);
  }

  if (isRealHardware) {
    saveDatabase();
    recordRealHistory5m(venue, table, now);
  }

  io.emit('telemetry:update', {
    venueId: venue.id,
    table,
    pocHistoryPoint: venue.id === 'ven-001' && table.id === 'T1'
      ? state.pocTelemetryHistory[state.pocTelemetryHistory.length - 1]
      : null,
    edgeConnection: state.edgeConnection,
    venueSummary: computeVenueSummary(venue)
  });

  return {
    ok: true,
    table,
    thresholds,
    commandAck: {
      inAlertMode: table.inAlertMode,
      nextIntervalMs: table.currentIntervalMs,
      ledState: table.status === 'alert' ? 'RED' : table.status === 'warning' ? 'AMBER' : 'GREEN'
    }
  };
}

// ============================================================================
// 5. AGREGACIONS PER ZONES I PER BARS
// ============================================================================
function computeVenueSummary(venue) {
  const thresholds = getEffectiveThresholds(venue);
  const tables = venue.tables || [];
  const totalTables = tables.length || 1;

  const avgAdc = Math.round(tables.reduce((acc, t) => acc + (t.soundAdc || 0), 0) / totalTables);
  const avgDba = Number((tables.reduce((acc, t) => acc + (t.dBA || 40), 0) / totalTables).toFixed(1));
  const maxDba = Number(Math.max(...tables.map((t) => t.dBA || 40)).toFixed(1));
  const maxAdc = Math.max(...tables.map((t) => t.soundAdc || 0));
  const maxAccel = Number(Math.max(...tables.map((t) => t.accelMs2 || 0)).toFixed(2));
  const avgBattery = Math.round(tables.reduce((acc, t) => acc + (t.battery ?? 90), 0) / totalTables);
  const minBattery = Math.min(...tables.map((t) => t.battery ?? 90));

  const alertTablesCount = tables.filter((t) => t.status === 'alert').length;
  const warningTablesCount = tables.filter((t) => t.status === 'warning').length;

  let overallStatus = 'normal';
  if (alertTablesCount > 0) overallStatus = 'alert';
  else if (warningTablesCount > 0) overallStatus = 'warning';

  const soundClassCounts = {
    'Veu': 0,
    'Soroll de cadires': 0,
    'Trànsit': 0,
    'Música': 0
  };
  const weightedScores = {
    'Veu': 0,
    'Soroll de cadires': 0,
    'Trànsit': 0,
    'Música': 0
  };

  tables.forEach((t) => {
    const cls = AI_SOUND_CLASSES.includes(t.aiSoundClass)
      ? t.aiSoundClass
      : (venue.defaultSoundClass || 'Veu');
    soundClassCounts[cls] += 1;
    const weight = t.status === 'alert' ? 3 : t.status === 'warning' ? 2 : 1;
    weightedScores[cls] += weight;
  });

  let dominantClass = venue.defaultSoundClass || 'Veu';
  let bestScore = -1;
  AI_SOUND_CLASSES.forEach((cls) => {
    if (weightedScores[cls] > bestScore) {
      bestScore = weightedScores[cls];
      dominantClass = cls;
    }
  });

  const aiSoundClass = (venue.manualSoundClass && AI_SOUND_CLASSES.includes(venue.manualSoundClass))
    ? venue.manualSoundClass
    : dominantClass;
  const aiConfidence = tables.length
    ? Math.round(tables.reduce((acc, t) => acc + (t.aiConfidence || 94), 0) / tables.length)
    : 94;

  const zoneStats = (venue.zones || []).map((zone) => {
    const zTables = tables.filter((t) => t.zoneId === zone.id);
    if (zTables.length === 0) {
      return { ...zone, tableCount: 0, avgDba: 40, avgAdc: 10, maxDba: 40, status: 'normal' };
    }
    const zAvgDba = Number((zTables.reduce((a, b) => a + b.dBA, 0) / zTables.length).toFixed(1));
    const zAvgAdc = Math.round(zTables.reduce((a, b) => a + b.soundAdc, 0) / zTables.length);
    const zMaxDba = Number(Math.max(...zTables.map((t) => t.dBA)).toFixed(1));
    const hasAlert = zTables.some((t) => t.status === 'alert');
    const hasWarning = zTables.some((t) => t.status === 'warning');
    return {
      ...zone,
      tableCount: zTables.length,
      avgDba: zAvgDba,
      avgAdc: zAvgAdc,
      maxDba: zMaxDba,
      status: hasAlert ? 'alert' : hasWarning ? 'warning' : 'normal'
    };
  });

  return {
    id: venue.id,
    name: venue.name,
    address: venue.address,
    district: venue.district,
    lat: venue.lat,
    lng: venue.lng,
    isPoCVenue: venue.isPoCVenue,
    gatewayId: venue.gatewayId,
    avgAdc,
    avgDba,
    maxAdc,
    maxDba,
    maxAccel,
    avgBattery,
    minBattery,
    aiSoundClass,
    aiConfidence,
    manualSoundClass: venue.manualSoundClass || null,
    soundClassCounts,
    alertTablesCount,
    warningTablesCount,
    totalTables: tables.length,
    overallStatus,
    alertsToday: venue.alertsToday,
    dragEventsToday: venue.dragEventsToday,
    chatterEventsToday: venue.chatterEventsToday,
    complianceScore: venue.complianceScore,
    thresholds,
    zoneStats
  };
}

function getFullClientState() {
  return {
    dbMetadata: state.dbMetadata,
    thresholds: state.thresholds,
    venues: state.venues.map((v) => ({
      ...v,
      summary: computeVenueSummary(v)
    })),
    pocTelemetryHistory: state.pocTelemetryHistory,
    alertsLog: state.alertsLog,
    edgeConnection: state.edgeConnection
  };
}

// ============================================================================
// 6. ENDPOINTS REST API + INSPECTOR DE LA BASE DE DADES
// ============================================================================
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'QuietVenue IoT Cloud Backend (Azure Spain Central Ready)',
    databaseFile: DB_FILE,
    dbMetadata: state.dbMetadata,
    uptimeSeconds: Math.round(process.uptime()),
    edgeConnected: state.edgeConnection.connected,
    timestamp: new Date().toISOString()
  });
});

// Inspector de la Base de Dades en viu (per demostrar l'emmagatzematge al Cloud)
app.get('/api/database', (req, res) => {
  const historyVenueIds = Object.keys(historyStore.venues || {});
  const totalBucketsStored = historyVenueIds.reduce(
    (acc, id) => acc + (Array.isArray(historyStore.venues[id]) ? historyStore.venues[id].length : 0),
    0
  );
  res.json({
    databaseInfo: state.dbMetadata,
    storageLocation: DB_FILE,
    recordsSummary: {
      totalVenues: state.venues.length,
      totalTablesMonitored: state.venues.reduce((acc, v) => acc + v.tables.length, 0),
      pocTelemetrySamplesStored: state.pocTelemetryHistory.length,
      alertsStored: state.alertsLog.length
    },
    realHistory14dSummary: {
      storageFile: HISTORY_FILE,
      retentionDays: 14,
      bucketMinutes: 5,
      totalBucketsStored,
      venuesWithData: historyVenueIds.filter((id) => (historyStore.venues[id] || []).length > 0)
    },
    thresholds: state.thresholds,
    edgeConnection: state.edgeConnection,
    latestPoCTelemetry: state.pocTelemetryHistory.slice(-15).reverse(),
    latestAlerts: state.alertsLog.slice(0, 15)
  });
});

app.get('/api/history/:venueId?', (req, res) => {
  const requestedId = req.params.venueId || req.query.venueId || 'ven-001';
  const venue = state.venues.find((v) => v.id === requestedId) || state.venues[0];
  const buckets = pruneVenueHistory(venue.id, Date.now());
  res.json({
    ok: true,
    venueId: venue.id,
    venueName: venue.name,
    retentionDays: 14,
    bucketMinutes: 5,
    totalBuckets: buckets.length,
    buckets
  });
});

app.get('/api/state', (req, res) => {
  res.json(getFullClientState());
});

app.get('/api/assistant/status', (req, res) => {
  res.json(getAssistantStatus({ state, historyStore }));
});

app.post('/api/assistant/chat', async (req, res) => {
  const { message, history } = req.body || {};
  if (!message || !String(message).trim()) {
    return res.status(400).json({ ok: false, error: 'Cal enviar una pregunta.' });
  }
  const result = await handleAssistantChat({
    message,
    history,
    state,
    historyStore,
    computeVenueSummary,
    AI_SOUND_CLASSES
  });
  res.json(result);
});

app.post('/api/telemetry', (req, res) => {
  const result = processIncomingTelemetry(req.body, req.body.protocol || 'HTTP');
  res.json(result);
});

app.put('/api/thresholds', (req, res) => {
  const body = req.body || {};

  if (body.soundWarningAdc !== undefined) {
    state.thresholds.soundWarningAdc = Number(body.soundWarningAdc);
    state.thresholds.soundWarningDba = adcToDba(state.thresholds.soundWarningAdc);
  } else if (body.soundWarningDba !== undefined) {
    state.thresholds.soundWarningDba = Number(body.soundWarningDba);
    state.thresholds.soundWarningAdc = dbaToAdc(state.thresholds.soundWarningDba);
  }

  if (body.soundAlertAdc !== undefined) {
    state.thresholds.soundAlertAdc = Number(body.soundAlertAdc);
    state.thresholds.soundAlertDba = adcToDba(state.thresholds.soundAlertAdc);
  } else if (body.soundAlertDba !== undefined) {
    state.thresholds.soundAlertDba = Number(body.soundAlertDba);
    state.thresholds.soundAlertAdc = dbaToAdc(state.thresholds.soundAlertDba);
  }

  if (body.motionWarningMs2 !== undefined) {
    state.thresholds.motionWarningMs2 = Number(body.motionWarningMs2);
  }
  if (body.motionAlertMs2 !== undefined) {
    state.thresholds.motionAlertMs2 = Number(body.motionAlertMs2);
  }
  if (body.normalIntervalMs !== undefined) {
    state.thresholds.normalIntervalMs = Number(body.normalIntervalMs);
  }
  if (body.alertIntervalMs !== undefined) {
    state.thresholds.alertIntervalMs = Number(body.alertIntervalMs);
  }
  if (body.quietTimeRequiredMs !== undefined) {
    state.thresholds.quietTimeRequiredMs = Number(body.quietTimeRequiredMs);
  }
  if (body.schedulePreset !== undefined) {
    state.thresholds.schedulePreset = body.schedulePreset;
  }

  state.thresholds.updatedAt = new Date().toISOString();
  state.thresholds.updatedBy = body.updatedBy || 'Ajuntament de Molins de Rei';

  if (body.clearCustomThresholds !== false) {
    state.venues.forEach((v) => {
      v.customThresholds = null;
    });
  }

  recalculateAllVenues();
  saveDatabase();

  const fullState = getFullClientState();
  io.emit('state:sync', fullState);
  io.emit('thresholds:updated', state.thresholds);

  res.json({ ok: true, thresholds: state.thresholds, state: fullState });
});

app.put('/api/venues/:id/thresholds', (req, res) => {
  const venue = state.venues.find((v) => v.id === req.params.id);
  if (!venue) return res.status(404).json({ error: 'Bar no trobat' });

  if (req.body.resetToGlobal) {
    venue.customThresholds = null;
  } else {
    const soundWarningAdc = req.body.soundWarningAdc !== undefined
      ? Number(req.body.soundWarningAdc)
      : state.thresholds.soundWarningAdc;
    const soundAlertAdc = req.body.soundAlertAdc !== undefined
      ? Number(req.body.soundAlertAdc)
      : state.thresholds.soundAlertAdc;

    venue.customThresholds = {
      soundWarningAdc,
      soundWarningDba: adcToDba(soundWarningAdc),
      soundAlertAdc,
      soundAlertDba: adcToDba(soundAlertAdc),
      motionWarningMs2: Number(req.body.motionWarningMs2 ?? state.thresholds.motionWarningMs2),
      motionAlertMs2: Number(req.body.motionAlertMs2 ?? state.thresholds.motionAlertMs2),
      normalIntervalMs: Number(req.body.normalIntervalMs ?? state.thresholds.normalIntervalMs),
      alertIntervalMs: Number(req.body.alertIntervalMs ?? state.thresholds.alertIntervalMs),
      quietTimeRequiredMs: Number(req.body.quietTimeRequiredMs ?? state.thresholds.quietTimeRequiredMs),
      schedulePreset: req.body.schedulePreset || 'custom',
      updatedBy: req.body.updatedBy || 'Ajuntament de Molins de Rei (Individual)',
      updatedAt: new Date().toISOString()
    };
  }

  recalculateAllVenues();
  saveDatabase();

  const fullState = getFullClientState();
  io.emit('state:sync', fullState);
  io.emit('thresholds:updated', {
    ...(venue.customThresholds || state.thresholds),
    venueId: venue.id,
    venueName: venue.name
  });
  res.json({ ok: true, venue: fullState.venues.find((v) => v.id === venue.id) });
});

app.put('/api/venues/:id/tables', (req, res) => {
  const venue = state.venues.find((v) => v.id === req.params.id);
  if (!venue) return res.status(404).json({ error: 'Bar no trobat' });

  const { tables } = req.body;
  if (Array.isArray(tables)) {
    tables.forEach((updated) => {
      const existing = venue.tables.find((t) => t.id === updated.id);
      if (existing) {
        if (updated.x !== undefined) existing.x = Math.max(4, Math.min(96, Number(updated.x)));
        if (updated.y !== undefined) existing.y = Math.max(6, Math.min(94, Number(updated.y)));
        if (updated.name !== undefined) existing.name = updated.name;
        if (updated.zoneId !== undefined) existing.zoneId = updated.zoneId;
        if (updated.seats !== undefined) existing.seats = Number(updated.seats);
      } else {
        const soundAdc = 15;
        venue.tables.push({
          id: updated.id || `T${venue.tables.length + 1}`,
          name: updated.name || `Taula ${venue.tables.length + 1}`,
          sensorId: updated.sensorId || `QB-NODE-0${venue.tables.length + 1}`,
          isPhysicalPoC: false,
          zoneId: updated.zoneId || venue.zones[0].id,
          x: Number(updated.x || 50),
          y: Number(updated.y || 50),
          seats: Number(updated.seats || 4),
          soundAdc,
          dBA: adcToDba(soundAdc),
          peakAdc: soundAdc,
          peakDba: adcToDba(soundAdc),
          accelMs2: 0.08,
          status: 'normal',
          cause: 'normal',
          causeLabel: 'Calma ambiental',
          defaultSoundClass: venue.defaultSoundClass || 'Veu',
          aiSoundClass: venue.defaultSoundClass || 'Veu',
          aiConfidence: 94,
          inAlertMode: false,
          currentIntervalMs: 3000,
          quietTimeMs: 0,
          battery: 100,
          lastUpdate: new Date().toISOString(),
          source: 'simulator'
        });
      }
    });
  }

  saveDatabase();
  const fullState = getFullClientState();
  io.emit('state:sync', fullState);
  res.json({ ok: true, tables: venue.tables });
});

app.post('/api/venues/:id/classify', (req, res) => {
  const venue = state.venues.find((v) => v.id === req.params.id);
  if (!venue) return res.status(404).json({ error: 'Bar no trobat' });

  const { aiSoundClass, tableId, auto } = req.body || {};

  if (auto === true || aiSoundClass === null) {
    if (tableId) {
      const table = venue.tables.find((t) => t.id === tableId);
      if (!table) return res.status(404).json({ error: 'Taula no trobada' });
      table.manualSoundClass = null;
      const cls = classifySoundAI(table.soundAdc, table.accelMs2, table.cause, table, venue);
      table.aiSoundClass = cls.aiSoundClass;
      table.aiConfidence = cls.aiConfidence;
    } else {
      venue.manualSoundClass = null;
      venue.tables.forEach((t) => {
        t.manualSoundClass = null;
        const cls = classifySoundAI(t.soundAdc, t.accelMs2, t.cause, t, venue);
        t.aiSoundClass = cls.aiSoundClass;
        t.aiConfidence = cls.aiConfidence;
      });
    }
  } else {
    if (!AI_SOUND_CLASSES.includes(aiSoundClass)) {
      return res.status(400).json({ error: `Classe invàlida. Classes vàlides: ${AI_SOUND_CLASSES.join(', ')}` });
    }
    if (tableId) {
      const table = venue.tables.find((t) => t.id === tableId);
      if (!table) return res.status(404).json({ error: 'Taula no trobada' });
      table.manualSoundClass = aiSoundClass;
      table.aiSoundClass = aiSoundClass;
      table.aiConfidence = 95;
    } else {
      venue.manualSoundClass = aiSoundClass;
      if (venue.tables[0]) {
        venue.tables[0].aiSoundClass = aiSoundClass;
        venue.tables[0].aiConfidence = 95;
      }
    }
  }

  saveDatabase();
  const fullState = getFullClientState();
  io.emit('state:sync', fullState);
  res.json({ ok: true, venue: fullState.venues.find((v) => v.id === venue.id) });
});

app.post('/api/alerts/:id/ack', (req, res) => {
  const alertItem = state.alertsLog.find((a) => a.id === req.params.id);
  if (alertItem) {
    alertItem.acknowledged = true;
    alertItem.acknowledgedAt = new Date().toISOString();
  }
  saveDatabase();
  io.emit('alerts:updated', state.alertsLog);
  res.json({ ok: true, alertsLog: state.alertsLog });
});

let pocManualHoldUntil = 0;

app.post('/api/simulate/poc', (req, res) => {
  const { scenario, soundAdc, accelMs2, demoSimulationActive } = req.body;

  if (typeof demoSimulationActive === 'boolean') {
    state.edgeConnection.demoSimulationActive = demoSimulationActive;
    saveDatabase();
    io.emit('state:sync', getFullClientState());
    return res.json({ ok: true, demoSimulationActive });
  }

  let simSound = soundAdc ?? 14;
  let simAccel = accelMs2 ?? 0.08;
  let simCause = req.body.cause;
  let simAiClass = req.body.aiSoundClass;

  if (scenario === 'calm') {
    simSound = 12;
    simAccel = 0.06;
    simAiClass = 'Veu';
    pocManualHoldUntil = 0;
  } else if (scenario === 'warning_chatter') {
    simSound = state.thresholds.soundWarningAdc + 4;
    simAccel = 0.35;
    simAiClass = 'Veu';
    pocManualHoldUntil = Date.now() + 12000;
  } else if (scenario === 'alert_chatter') {
    simSound = state.thresholds.soundAlertAdc + 25;
    simAccel = 0.45;
    simAiClass = 'Veu';
    pocManualHoldUntil = Date.now() + 12000;
  } else if (scenario === 'alert_drag') {
    simSound = state.thresholds.soundAlertAdc + 18;
    simAccel = Number((state.thresholds.motionAlertMs2 + 0.65).toFixed(2));
    simAiClass = 'Soroll de cadires';
    pocManualHoldUntil = Date.now() + 12000;
  } else if (scenario === 'alert_impact') {
    simSound = state.thresholds.soundWarningAdc + 2;
    simAccel = Number((state.thresholds.motionAlertMs2 + 0.95).toFixed(2));
    simAiClass = 'Soroll de cadires';
    pocManualHoldUntil = Date.now() + 12000;
  } else if (scenario === 'alert_traffic') {
    simSound = state.thresholds.soundAlertAdc + 14;
    simAccel = 0.14;
    simCause = 'traffic';
    simAiClass = 'Trànsit';
    pocManualHoldUntil = Date.now() + 12000;
  } else if (scenario === 'alert_music') {
    simSound = state.thresholds.soundAlertAdc + 16;
    simAccel = 0.18;
    simCause = 'music';
    simAiClass = 'Música';
    pocManualHoldUntil = Date.now() + 12000;
  }

  const result = processIncomingTelemetry(
    {
      venueId: req.body.venueId || 'ven-001',
      tableId: req.body.tableId || 'T1',
      soundAdc: simSound,
      accelMs2: simAccel,
      cause: simCause,
      aiSoundClass: simAiClass,
      source: req.body.source || 'simulator'
    },
    'Simulator'
  );

  saveDatabase();
  res.json(result);
});

// ============================================================================
// 7. SERVIR ELS 2 FRONTENDS COMPILATS DES DEL MATEIX AZURE WEB APP
// ============================================================================
const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use('/bar', express.static(path.join(publicDir, 'bar')));
  app.use('/ajuntament', express.static(path.join(publicDir, 'ajuntament')));
  app.use(express.static(publicDir));

  app.get('/bar/*', (req, res) => {
    res.sendFile(path.join(publicDir, 'bar', 'index.html'));
  });
  app.get('/ajuntament/*', (req, res) => {
    res.sendFile(path.join(publicDir, 'ajuntament', 'index.html'));
  });
}

// ============================================================================
// 8. WEBSOCKETS (Socket.IO) & BROKER MQTT INTEGRAT (Aedes port 1883)
// ============================================================================
io.on('connection', (socket) => {
  socket.emit('state:sync', getFullClientState());

  socket.on('edge:telemetry', (payload) => {
    processIncomingTelemetry(payload, 'WebSocket');
  });
});

const mqttServer = net.createServer(aedes.handle);
mqttServer.on('error', (err) => {
  console.warn(`[MQTT Broker] Port ${MQTT_PORT} no disponible en aquest entorn (${err.code}). HTTP + WebSockets actius.`);
});
mqttServer.listen(MQTT_PORT, () => {
  console.log(`[MQTT Broker] Escoltant al port ${MQTT_PORT} (Tòpic: quietvenue/telemetry)`);
});

aedes.on('publish', (packet, client) => {
  if (!client) return;
  const topic = packet.topic;
  if (topic.startsWith('quietvenue/') || topic.startsWith('quietbar/')) {
    try {
      const payloadStr = packet.payload.toString();
      const data = JSON.parse(payloadStr);
      processIncomingTelemetry({ ...data, source: 'hardware_live' }, 'MQTT');
    } catch (err) {
      console.error('[MQTT] Error parsejant JSON:', err.message);
    }
  }
});

// ============================================================================
// 9. BUCLE DE SIMULACIÓ AMBIENTAL PER A LA CIUTAT I TAULES SECUNDÀRIES
// ============================================================================
let tickCount = 0;
setInterval(() => {
  tickCount += 1;
  if (
    state.edgeConnection.connected &&
    state.edgeConnection.lastPacketAt &&
    Date.now() - new Date(state.edgeConnection.lastPacketAt).getTime() > 15000
  ) {
    state.edgeConnection.connected = false;
  }

  state.venues.forEach((venue) => {
    const thresholds = getEffectiveThresholds(venue);
    venue.tables.forEach((table) => {
      if (table.isPhysicalPoC) {
        if (
          state.edgeConnection.demoSimulationActive &&
          !state.edgeConnection.connected &&
          Date.now() > pocManualHoldUntil
        ) {
          const r = Math.random();
          let nextAdc;
          let nextAccel;
          if (r > 0.92) {
            nextAdc = 42 + Math.round(Math.random() * 8);
            nextAccel = Number((2.15 + Math.random() * 0.25).toFixed(2));
          } else if (r > 0.80) {
            nextAdc = 30 + Math.round(Math.random() * 7);
            nextAccel = Number((0.15 + Math.random() * 0.20).toFixed(2));
          } else {
            nextAdc = 14 + Math.round(Math.random() * 10);
            nextAccel = Number((0.06 + Math.random() * 0.12).toFixed(2));
          }
          processIncomingTelemetry(
            {
              venueId: venue.id,
              tableId: table.id,
              soundAdc: nextAdc,
              accelMs2: nextAccel,
              source: 'simulator'
            },
            'Simulator'
          );
        }
        return;
      }

      let newAdc;
      let newAccel;
      if (venue.activityProfile === 'lively') {
        newAdc = 38 + Math.round(Math.random() * 11);
        newAccel = Math.random() < 0.30
          ? Number((2.15 + Math.random() * 0.23).toFixed(2))
          : Number((0.15 + Math.random() * 0.20).toFixed(2));
      } else if (venue.activityProfile === 'moderate') {
        newAdc = 27 + Math.round(Math.random() * 9);
        newAccel = Math.random() < 0.12
          ? Number((1.35 + Math.random() * 0.45).toFixed(2))
          : Number((0.08 + Math.random() * 0.17).toFixed(2));
      } else {
        newAdc = 14 + Math.round(Math.random() * 10);
        newAccel = Number((0.05 + Math.random() * 0.11).toFixed(2));
      }

      const evalRes = evaluateReading(newAdc, newAccel, table, thresholds, 3000);
      const cls = classifySoundAI(newAdc, newAccel, evalRes.cause, table, venue);
      table.soundAdc = newAdc;
      table.dBA = evalRes.dBA;
      table.peakAdc = Math.max(table.peakAdc || 0, newAdc);
      table.peakDba = Math.max(table.peakDba || 0, evalRes.dBA);
      table.accelMs2 = newAccel;
      table.status = evalRes.status;
      table.cause = evalRes.cause;
      table.causeLabel = evalRes.causeLabel;
      table.aiSoundClass = cls.aiSoundClass;
      table.aiConfidence = cls.aiConfidence;
      table.inAlertMode = evalRes.inAlertMode;
      table.currentIntervalMs = evalRes.currentIntervalMs;
      table.lastUpdate = new Date().toISOString();
    });
  });

  // Persistim a la Base de Dades cada ~30 segons
  if (tickCount % 10 === 0) {
    saveDatabase();
  }

  io.emit('city:heartbeat', {
    venues: state.venues.map((v) => ({
      ...v,
      summary: computeVenueSummary(v)
    })),
    edgeConnection: state.edgeConnection
  });
}, 3000);

server.listen(PORT, () => {
  console.log(`=============================================================`);
  console.log(`  QuietVenue IoT Cloud Server actiu al port ${PORT}`);
  console.log(`  - Portal Principal       : http://localhost:${PORT}/`);
  console.log(`  - FrontEnd 1 (Bar)       : http://localhost:${PORT}/bar`);
  console.log(`  - FrontEnd 2 (Ajuntament): http://localhost:${PORT}/ajuntament`);
  console.log(`  - Inspector Base Dades   : http://localhost:${PORT}/api/database`);
  console.log(`=============================================================`);
});
