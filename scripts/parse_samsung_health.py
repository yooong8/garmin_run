#!/usr/bin/env python3
"""
Samsung Health CSV -> Garmin Standard Schema Parser & Merger
- Parses com.samsung.shealth.exercise*.csv safely (skips metadata row, handles trailing commas)
- Converts start_time + time_offset to KST (UTC+09:00)
- Filters running activities in 2026-09-22 00:00:00 ~ 2026-11-18 23:59:59 KST
- Normalizes to unified activities_data.json schema & deduplicates within +-30 min of Garmin
"""

import csv
import glob
import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

KST = timezone(timedelta(hours=9))
WINDOW_START = datetime(2026, 9, 22, 0, 0, 0, tzinfo=KST)
WINDOW_END = datetime(2026, 11, 18, 23, 59, 59, tzinfo=KST)

# Samsung Health exercise_type codes for running
# 1002 = Running (outdoor/trail), 15005 = Treadmill running
RUNNING_TYPES = {"1002", "15005"}


def fmt_pace(sec_per_km: float | None) -> str | None:
    if not sec_per_km or sec_per_km <= 0:
        return None
    m = int(sec_per_km // 60)
    s = round(sec_per_km % 60)
    if s == 60:
        m += 1
        s = 0
    return f"{m}'{s:02d}\"/km"


def parse_float(val: str) -> float | None:
    if val is None:
        return None
    val = val.strip()
    if not val:
        return None
    try:
        return float(val)
    except ValueError:
        return None


def parse_kst_datetime(utc_str: str, offset_str: str) -> datetime | None:
    if not utc_str:
        return None
    raw = utc_str.strip()
    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S"):
        try:
            dt_utc = datetime.strptime(raw, fmt).replace(tzinfo=timezone.utc)
            break
        except ValueError:
            dt_utc = None
    if dt_utc is None:
        return None

    # Apply time_offset if present, then normalize to KST (UTC+9)
    m = re.match(r"UTC([+-])(\d{2})(\d{2})", (offset_str or "").strip())
    if m:
        sign = 1 if m.group(1) == "+" else -1
        tz = timezone(timedelta(minutes=sign * (int(m.group(2)) * 60 + int(m.group(3)))))
        return dt_utc.astimezone(tz).astimezone(KST)
    return dt_utc.astimezone(KST)


def find_exercise_csv(folder: Path) -> Path:
    patterns = [
        str(folder / "com.samsung.shealth.exercise.[0-9]*.csv"),
        str(folder / "com.samsung.shealth.exercise*.csv"),
    ]
    for pat in patterns:
        matches = sorted(glob.glob(pat))
        # Prefer the primary exercise file (not .custom_exercise, .hr_zone, etc.)
        for p in matches:
            name = os.path.basename(p)
            if re.match(r"^com\.samsung\.shealth\.exercise\.\d+\.csv$", name):
                return Path(p)
        if matches:
            return Path(matches[0])
    raise FileNotFoundError(f"Samsung Health exercise CSV not found in {folder}")


def parse_samsung_runs(csv_path: Path) -> list[dict]:
    records = []
    with csv_path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.reader(f)
        _meta_row = next(reader, None)  # Skip metadata row
        header = next(reader, None)
        if not header:
            return records

        # Build normalized column map (strip trailing empty header if any)
        header = [h.strip() for h in header]
        col_map = {h: idx for idx, h in enumerate(header)}

        def get(row: list[str], short_name: str) -> str:
            idx = col_map.get(short_name)
            if idx is None:
                idx = col_map.get(f"com.samsung.health.exercise.{short_name}")
            if idx is None or idx >= len(row):
                return ""
            return row[idx].strip()

        for row in reader:
            if len(row) < len(header):
                continue
            # Trim trailing comma column shift safely
            row = row[: len(header)]

            ex_type = get(row, "exercise_type")
            if ex_type not in RUNNING_TYPES:
                continue

            dt_kst = parse_kst_datetime(get(row, "start_time"), get(row, "time_offset"))
            if not dt_kst or not (WINDOW_START <= dt_kst <= WINDOW_END):
                continue

            dist_m = parse_float(get(row, "distance")) or 0.0
            dur_ms = parse_float(get(row, "duration")) or 0.0
            if dist_m <= 0 or dur_ms <= 0:
                continue

            dist_km = round(dist_m / 1000.0, 2)
            dur_sec = int(round(dur_ms / 1000.0))
            avg_pace_sec = int(round(dur_sec / (dist_m / 1000.0)))
            avg_pace = fmt_pace(avg_pace_sec)

            avg_hr_f = parse_float(get(row, "mean_heart_rate"))
            max_hr_f = parse_float(get(row, "max_heart_rate"))
            avg_hr = int(round(avg_hr_f)) if avg_hr_f and avg_hr_f > 0 else None
            max_hr = int(round(max_hr_f)) if max_hr_f and max_hr_f > 0 else None

            cad_f = parse_float(get(row, "mean_cadence"))
            avg_cadence = None
            if cad_f and cad_f > 0:
                # Correct single-foot cadence (<110 spm) to Garmin two-foot standard (x2).
                # Note: 110~139 spm on slow walk-jog cooldowns is already two-foot spm.
                if cad_f < 110:
                    cad_f *= 2.0
                avg_cadence = int(round(cad_f))

            elev_gain_f = parse_float(get(row, "altitude_gain"))
            elev_gain = round(elev_gain_f, 1) if elev_gain_f is not None else 0.0
            title = get(row, "title")

            if ex_type == "15005":
                activity_type = "treadmill_run"
            elif (dist_km > 0 and (elev_gain / dist_km) >= 25.0) or ("트레일" in title) or ("trail" in title.lower()):
                activity_type = "trail_run"
            else:
                activity_type = "road_run"

            ef = None
            if activity_type == "road_run" and avg_hr and dur_sec > 0:
                speed_m_per_min = dist_m / (dur_sec / 60.0)
                ef = round(speed_m_per_min / avg_hr, 3)

            records.append(
                {
                    "source": "samsung",
                    "date": dt_kst.strftime("%Y-%m-%d"),
                    "startTimeKst": dt_kst.strftime("%Y-%m-%d %H:%M:%S"),
                    "activityType": activity_type,
                    "title": title or ("트레드밀 러닝" if activity_type == "treadmill_run" else ("트레일 러닝" if activity_type == "trail_run" else "로드 러닝")),
                    "distanceKm": dist_km,
                    "durationSec": dur_sec,
                    "avgPace": avg_pace,
                    "avgPaceSec": avg_pace_sec,
                    "avgHr": avg_hr,
                    "maxHr": max_hr,
                    "avgCadence": avg_cadence,
                    "elevationGainM": elev_gain,
                    "aerobicEfficiency": ef,
                    "trainingLoad": None,
                    "vo2Max": None,
                }
            )

    records.sort(key=lambda x: x["startTimeKst"])
    return records


def deduplicate_with_garmin(garmin_records: list[dict], samsung_records: list[dict]) -> list[dict]:
    garmin_times = [
        datetime.strptime(r["startTimeKst"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=KST)
        for r in garmin_records
    ]
    kept = []
    for s in samsung_records:
        st = datetime.strptime(s["startTimeKst"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=KST)
        if any(abs((st - gt).total_seconds()) <= 1800 for gt in garmin_times):
            continue
        kept.append(s)
    return kept


if __name__ == "__main__":
    root = Path(__file__).resolve().parent.parent
    csv_file = find_exercise_csv(root / "261220_samsung health_csv")
    samsung_runs = parse_samsung_runs(csv_file)

    data_file = root / "activities_data.json"
    garmin_runs = []
    if data_file.exists():
        existing = json.loads(data_file.read_text(encoding="utf-8"))
        garmin_runs = [a for a in existing.get("activities", []) if a.get("source") == "garmin"]

    merged_samsung = deduplicate_with_garmin(garmin_runs, samsung_runs)
    print(f"Parsed {len(samsung_runs)} Samsung Health runs; {len(merged_samsung)} kept after +-30m dedup:")
    for r in merged_samsung:
        print(
            f"{r['startTimeKst']} | {r['activityType']:13s} | {r['distanceKm']:5.2f}km | "
            f"{r['avgPace']:9s} | HR:{str(r['avgHr']):>3s}/{str(r['maxHr']):>3s} | "
            f"Cad:{str(r['avgCadence']):>3s} | Elev:+{r['elevationGainM']:5.1f}m | EF:{r['aerobicEfficiency']}"
        )
