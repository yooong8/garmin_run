import fs from 'fs';
import path from 'path';

const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const samsungCsvDir = path.join(rootDir, '261220_samsung health_csv');
const outputPath = path.join(rootDir, 'activities_data.json');

function findSamsungCsv(dir) {
  const files = fs.readdirSync(dir).filter(f => /^com\.samsung\.shealth\.exercise\.\d+\.csv$/.test(f)).sort();
  if (!files.length) throw new Error(`Samsung Health exercise CSV not found in ${dir}`);
  return path.join(dir, files[files.length - 1]);
}
const samsungCsvPath = findSamsungCsv(samsungCsvDir);

const fmtPace = (secPerKm) => {
  if (!secPerKm || !isFinite(secPerKm) || secPerKm <= 0) return null;
  let m = Math.floor(secPerKm / 60);
  let s = Math.round(secPerKm % 60);
  if (s === 60) { m++; s = 0; }
  return `${m}'${String(s).padStart(2, '0')}"/km`;
};

const fmtPaceShort = (secPerKm) => {
  const p = fmtPace(secPerKm);
  return p ? p.replace('/km', '') : '-';
};

// RFC-4180 CSV parser
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += ch;
    } else {
      if (ch === '"') inQ = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\r') {}
      else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

// 1. Load existing Garmin activities from activities_data.json
const existingData = fs.existsSync(outputPath) ? JSON.parse(fs.readFileSync(outputPath, 'utf8')) : { activities: [] };
const garminNormalized = (existingData.activities || []).filter(a => a.source === 'garmin');

// 2. Parse Samsung Health CSV (2026-09-22 00:00:00 ~ 2026-11-18 23:59:59 KST, running only)
const csvRows = parseCsv(fs.readFileSync(samsungCsvPath, 'utf8'));
const header = csvRows[1].map(h => h.trim());
const colMap = new Map(header.map((h, i) => [h, i]));
const getCol = (row, name) => {
  const idx = colMap.has(name) ? colMap.get(name) : colMap.get('com.samsung.health.exercise.' + name);
  return (idx !== undefined && idx < row.length) ? row[idx].trim() : '';
};

const toKstStr = (utcStr) => {
  if (!utcStr) return null;
  const d = new Date(utcStr.replace(' ', 'T') + 'Z');
  if (isNaN(d.getTime())) return null;
  const kst = new Date(d.getTime() + 9 * 3600 * 1000);
  return kst.toISOString().replace('T', ' ').slice(0, 19);
};

const samsungCandidates = [];
for (let i = 2; i < csvRows.length; i++) {
  const r = csvRows[i];
  if (r.length < header.length) continue;
  const trimmed = r.slice(0, header.length); // prevent trailing comma column shift

  const exType = getCol(trimmed, 'exercise_type');
  if (exType !== '1002' && exType !== '15005') continue;

  const kst = toKstStr(getCol(trimmed, 'start_time'));
  if (!kst || kst < '2026-09-22 00:00:00' || kst > '2026-11-18 23:59:59') continue;

  const distM = parseFloat(getCol(trimmed, 'distance')) || 0;
  const durMs = parseFloat(getCol(trimmed, 'duration')) || 0;
  if (distM <= 0 || durMs <= 0) continue;

  const distKm = Number((distM / 1000).toFixed(2));
  const durSec = Math.round(durMs / 1000);
  const avgPaceSec = Math.round(durSec / (distM / 1000));
  const avgHrF = parseFloat(getCol(trimmed, 'mean_heart_rate'));
  const maxHrF = parseFloat(getCol(trimmed, 'max_heart_rate'));
  const avgHr = (!isNaN(avgHrF) && avgHrF > 0) ? Math.round(avgHrF) : null;
  const maxHr = (!isNaN(maxHrF) && maxHrF > 0) ? Math.round(maxHrF) : null;

  let cadF = parseFloat(getCol(trimmed, 'mean_cadence'));
  let avgCadence = null;
  let cadAdjusted = false;
  if (!isNaN(cadF) && cadF > 0) {
    // True single-foot cadence (<110) -> multiply by 2; 110~139 on walk-jog cooldown is already 2-foot
    if (cadF < 110) { cadF *= 2; cadAdjusted = true; }
    avgCadence = Math.round(cadF);
  }

  const elevF = parseFloat(getCol(trimmed, 'altitude_gain'));
  const elevGain = !isNaN(elevF) ? Number(elevF.toFixed(1)) : 0;
  const title = getCol(trimmed, 'title');

  let activityType = 'road_run';
  if (exType === '15005') {
    activityType = 'treadmill_run';
  } else if ((distKm > 0 && (elevGain / distKm) >= 25) || /트레일|trail/i.test(title)) {
    activityType = 'trail_run';
  }

  const ef = (activityType === 'road_run' && avgHr && durSec > 0)
    ? Number(((distM / (durSec / 60)) / avgHrF).toFixed(3))
    : null;

  samsungCandidates.push({
    source: 'samsung',
    date: kst.slice(0, 10),
    startTimeKst: kst,
    activityType,
    rawType: exType,
    title: title || (activityType === 'treadmill_run' ? '트레드밀 러닝' : (activityType === 'trail_run' ? '트레일 러닝' : '로드 러닝')),
    distanceKm: distKm,
    durationSec: durSec,
    avgPace: fmtPace(avgPaceSec),
    avgPaceSec,
    avgHr,
    maxHr,
    avgCadence,
    elevationGainM: elevGain,
    aerobicEfficiency: ef,
    trainingLoad: null,
    vo2Max: null,
    _elevPerKm: Number((elevGain / distKm).toFixed(1)),
    _cadAdjusted: cadAdjusted
  });
}

// 3. Deduplicate against Garmin (+-30 minutes)
const parseKstMs = (s) => new Date(s.replace(' ', 'T') + '+09:00').getTime();
const garminMsList = garminNormalized.map(g => parseKstMs(g.startTimeKst));

const samsungMerged = [];
const samsungSkipped = [];
for (const s of samsungCandidates.sort((a, b) => a.startTimeKst.localeCompare(b.startTimeKst))) {
  const sMs = parseKstMs(s.startTimeKst);
  const dup = garminMsList.some(gMs => Math.abs(sMs - gMs) <= 30 * 60 * 1000);
  if (dup) samsungSkipped.push(s);
  else {
    const clean = { ...s };
    delete clean._elevPerKm;
    delete clean._cadAdjusted;
    samsungMerged.push(clean);
  }
}

console.log(`\n=== SAMSUNG HEALTH MERGE INSPECTION TABLE (2026-09-22 ~ 2026-11-18 KST) ===`);
console.log(`Candidates: ${samsungCandidates.length} | Merged: ${samsungMerged.length} | Skipped (+-30m dup): ${samsungSkipped.length}`);
console.log(`No | Start Time (KST)    | Type          | Dist(km) | Dur(m) | Pace       | HR(avg/max) | Cad | Elev(+m, m/km) | EF`);
console.log(`---+---------------------+---------------+----------+--------+------------+-------------+-----+----------------+------`);
samsungCandidates.sort((a, b) => a.startTimeKst.localeCompare(b.startTimeKst)).forEach((r, idx) => {
  console.log(
    `${String(idx + 1).padStart(2)} | ${r.startTimeKst} | ${r.activityType.padEnd(13)} | ${r.distanceKm.toFixed(2).padStart(8)} | ${(r.durationSec / 60).toFixed(1).padStart(6)} | ${(r.avgPace || '-').padStart(10)} | ${String(r.avgHr ?? '-').padStart(3)}/${String(r.maxHr ?? '-').padStart(3)}     | ${String(r.avgCadence ?? '-').padStart(3)} | +${r.elevationGainM.toFixed(1).padStart(5)} (${String(r._elevPerKm).padStart(4)}) | ${r.aerobicEfficiency ?? '-'}`
  );
});

// 4. Write unified activities_data.json (sorted newest first)
const unified = [...garminNormalized, ...samsungMerged].sort((a, b) => b.startTimeKst.localeCompare(a.startTimeKst));
const outputObj = {
  generatedAt: '2026-12-20T14:30:00+09:00',
  sources: {
    garmin: garminNormalized.length,
    samsung: samsungMerged.length,
    samsungWindowKst: '2026-09-22 00:00:00 ~ 2026-11-18 23:59:59'
  },
  totalActivities: unified.length,
  activities: unified
};
fs.writeFileSync(outputPath, JSON.stringify(outputObj, null, 2), 'utf8');
console.log(`\nSaved unified dataset -> ${outputPath} (${unified.length} activities)`);

// 5. Compute ALL recalculated dashboard stats!
const isRun = (a) => ['road_run', 'trail_run', 'treadmill_run'].includes(a.activityType);

function windowStats(startDateStr, endDateStr, label) {
  const sub = unified.filter(a => a.date >= startDateStr && a.date <= endDateStr);
  const runs = sub.filter(isRun);
  const road = runs.filter(a => a.activityType === 'road_run');
  const trail = runs.filter(a => a.activityType === 'trail_run');
  const tread = runs.filter(a => a.activityType === 'treadmill_run');

  const sumKm = arr => arr.reduce((s, a) => s + a.distanceKm, 0);
  const sumSec = arr => arr.reduce((s, a) => s + a.durationSec, 0);

  const roadKm = sumKm(road);
  const roadSec = sumSec(road);
  const roadPaceSec = roadKm > 0 ? roadSec / roadKm : 0;
  const roadHrDur = road.filter(a => a.avgHr).reduce((s, a) => s + a.durationSec, 0);
  const roadAvgHr = roadHrDur > 0 ? road.filter(a => a.avgHr).reduce((s, a) => s + a.avgHr * a.durationSec, 0) / roadHrDur : 0;
  const roadCadDur = road.filter(a => a.avgCadence).reduce((s, a) => s + a.durationSec, 0);
  const roadAvgCad = roadCadDur > 0 ? road.filter(a => a.avgCadence).reduce((s, a) => s + a.avgCadence * a.durationSec, 0) / roadCadDur : 0;
  const roadEF = (roadKm > 0 && roadAvgHr > 0) ? ((roadKm * 1000 / (roadSec / 60)) / roadAvgHr) : 0;

  console.log(`\n[${label}: ${startDateStr} ~ ${endDateStr}]`);
  console.log(`  Runs: ${runs.length} (${sumKm(runs).toFixed(1)} km) | Road: ${road.length} (${roadKm.toFixed(1)} km) | Trail: ${trail.length} (${sumKm(trail).toFixed(1)} km) | Tread: ${tread.length} (${sumKm(tread).toFixed(1)} km)`);
  console.log(`  Pure Road -> Pace: ${fmtPaceShort(roadPaceSec)} | HR: ${Math.round(roadAvgHr)} | Cad: ${Math.round(roadAvgCad)} | EF: ${roadEF.toFixed(3)}`);
  return { totalKm: Number(sumKm(runs).toFixed(1)), runs: runs.length, roadKm: Number(roadKm.toFixed(1)), roadRuns: road.length, trailKm: Number(sumKm(trail).toFixed(1)), treadKm: Number(sumKm(tread).toFixed(1)), roadPace: fmtPaceShort(roadPaceSec), roadAvgHr: Math.round(roadAvgHr), roadAvgCad: Math.round(roadAvgCad), roadEF: Number(roadEF.toFixed(3)) };
}

windowStats('2026-11-21', '2026-12-20', '30d');
windowStats('2026-09-22', '2026-12-20', '90d');
windowStats('2026-06-24', '2026-12-20', '180d');
windowStats('2026-03-01', '2026-12-20', 'Full');
windowStats('2026-12-14', '2026-12-20', 'Last 7d');

// Monthly breakdown (unified!)
const months = ['2026-03','2026-04','2026-05','2026-06','2026-07','2026-08','2026-09','2026-10','2026-11','2026-12'];
const predMap = {
  '2026-03': 2783, '2026-04': 2917, '2026-05': 2946, '2026-06': 2861,
  '2026-07': 2953, '2026-08': 2989, '2026-09': 2522, '2026-10': null,
  '2026-11': 2619, '2026-12': 2664
};
const monthlyJson = months.map(m => {
  const sub = unified.filter(a => a.date.startsWith(m));
  let roadKm=0, trailKm=0, treadKm=0;
  let roadMin=0, trailMin=0, strengthMin=0, swimMin=0, tennisMin=0, otherMin=0;
  let roadSec=0, roadHrW=0, roadHrSec=0, load=0;
  let samsungRuns=0;
  const vo2s = [];
  for (const a of sub) {
    const min = a.durationSec / 60;
    if (a.source === 'samsung') samsungRuns++;
    // Estimate training load for Samsung runs when null? No, keep Garmin load cleanly OR estimate? Let's keep real Garmin load & note Samsung volume clearly! Wait: if load=0 in Oct while roadKm=63.2km, load line dipping to 0 looks weird unless null or estimated! Let's check: better to set load to null if only samsung (no Garmin load) so the chart cleanly bridges or shows dashed gap, OR show real roadKm accurately! Let's check actual Garmin load per month!
    if (a.trainingLoad != null) load += a.trainingLoad;
    if (a.vo2Max != null) vo2s.push(a.vo2Max);

    if (a.activityType === 'road_run') {
      roadKm += a.distanceKm; roadMin += min; roadSec += a.durationSec;
      if (a.avgHr) { roadHrW += a.avgHr * a.durationSec; roadHrSec += a.durationSec; }
    } else if (a.activityType === 'trail_run') {
      trailKm += a.distanceKm; trailMin += min;
    } else if (a.activityType === 'hiking') {
      trailMin += min;
    } else if (a.activityType === 'treadmill_run') {
      treadKm += a.distanceKm; roadMin += min;
    } else if (a.activityType === 'strength') {
      strengthMin += min;
    } else if (a.activityType === 'swimming') {
      swimMin += min;
    } else if (a.activityType === 'tennis') {
      tennisMin += min;
    } else {
      otherMin += min;
    }
  }
  const avgEF = (roadKm > 0 && roadHrSec > 0) ? Number(((roadKm * 1000 / (roadSec / 60)) / (roadHrW / roadHrSec)).toFixed(3)) : null;
  const avgVO2 = vo2s.length ? Number((vo2s.reduce((x, y) => x + y, 0) / vo2s.length).toFixed(1)) : null;
  return {
    month: m,
    label: m.slice(2).replace('-', '.'),
    roadKm: Number(roadKm.toFixed(1)),
    trailKm: Number(trailKm.toFixed(1)),
    treadKm: Number(treadKm.toFixed(1)),
    roadMin: Math.round(roadMin),
    trailMin: Math.round(trailMin),
    strengthMin: Math.round(strengthMin),
    swimMin: Math.round(swimMin),
    tennisMin: Math.round(tennisMin),
    otherMin: Math.round(otherMin),
    load: load > 0 ? Math.round(load) : null,
    avgEF,
    avgVO2,
    pred10kSec: predMap[m],
    samsungRuns
  };
});

console.log('\n=== UNIFIED MONTHLY BREAKDOWN ===');
monthlyJson.forEach(m => {
  console.log(`${m.month} | Road:${m.roadKm.toFixed(1).padStart(5)}km | Trail:${m.trailKm.toFixed(1).padStart(4)}km | Tread:${m.treadKm.toFixed(1).padStart(4)}km | Samsung:${String(m.samsungRuns).padStart(2)} | EF:${String(m.avgEF ?? '-').padStart(5)} | VO2:${String(m.avgVO2 ?? '-').padStart(4)} | Load:${m.load ?? '-'}`);
});

// Unified Pure Road EF points (>= 3.0km, avgHr > 0)
const roadEFSeries = unified
  .filter(a => a.activityType === 'road_run' && a.distanceKm >= 3.0 && a.avgHr)
  .sort((a, b) => a.startTimeKst.localeCompare(b.startTimeKst))
  .map(a => {
    const norm150 = fmtPaceShort(400 / a.aerobicEfficiency);
    return {
      date: a.date,
      label: a.date.slice(5).replace('-', '/'),
      source: a.source,
      km: a.distanceKm,
      pace: fmtPaceShort(a.avgPaceSec),
      hr: a.avgHr,
      ef: a.aerobicEfficiency,
      norm150
    };
  });

console.log(`\nUnified Pure Road EF Points (>=3km): ${roadEFSeries.length} runs (Garmin: ${roadEFSeries.filter(x=>x.source==='garmin').length}, Samsung: ${roadEFSeries.filter(x=>x.source==='samsung').length})`);

// Discipline totals
const disc = { road: 0, trail: 0, strength: 0, swim: 0, tennis: 0, other: 0 };
const discCnt = { road: 0, trail: 0, strength: 0, swim: 0, tennis: 0, other: 0 };
for (const a of unified) {
  const min = a.durationSec / 60;
  if (a.activityType === 'road_run' || a.activityType === 'treadmill_run') { disc.road += min; discCnt.road++; }
  else if (a.activityType === 'trail_run' || a.activityType === 'hiking') { disc.trail += min; discCnt.trail++; }
  else if (a.activityType === 'strength') { disc.strength += min; discCnt.strength++; }
  else if (a.activityType === 'swimming') { disc.swim += min; discCnt.swim++; }
  else if (a.activityType === 'tennis') { disc.tennis += min; discCnt.tennis++; }
  else { disc.other += min; discCnt.other++; }
}
const totalMin = Object.values(disc).reduce((s, v) => s + v, 0);
console.log('\n=== UNIFIED DISCIPLINE TOTALS ===');
Object.keys(disc).forEach(k => {
  console.log(`  ${k.padEnd(10)}: ${discCnt[k]} sessions | ${(disc[k]/60).toFixed(1)}h | ${(disc[k]/totalMin*100).toFixed(1)}%`);
});

// Recent 10 major running sessions (>= 3km)
const recent10 = unified
  .filter(a => isRun(a) && a.distanceKm >= 3.0)
  .slice(0, 10)
  .map(a => ({
    date: a.date,
    source: a.source,
    type: a.activityType === 'road_run' ? '로드 러닝' : (a.activityType === 'trail_run' ? '트레일 러닝' : '트레드밀'),
    typeKey: a.activityType,
    km: a.distanceKm,
    min: Number((a.durationSec / 60).toFixed(1)),
    pace: fmtPaceShort(a.avgPaceSec),
    hr: a.avgHr,
    maxHr: a.maxHr,
    cad: a.avgCadence,
    ef: a.aerobicEfficiency ?? Number(((a.distanceKm * 1000 / (a.durationSec / 60)) / (a.avgHr || 150)).toFixed(2)),
    load: a.trainingLoad,
    elev: Math.round(a.elevationGainM || 0)
  }));

console.log('\n=== RECENT 10 MAJOR RUNS (>=3km) ===');
recent10.forEach(r => console.log(`${r.date} [${r.source.padEnd(7)}] ${r.type.padEnd(6)} ${r.km.toFixed(2)}km ${r.pace} HR:${r.hr}/${r.maxHr} Cad:${r.cad} EF:${r.ef} Elev:+${r.elev}m`));

// Done! Unified activities_data.json updated cleanly.
