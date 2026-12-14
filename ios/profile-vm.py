"""Summarize one profile-vm.sh recording, using only Python's standard library."""
import csv
import json
import math
import re
import statistics as stats
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime
from pathlib import Path


def read_tables(folder, targets):
    # Instruments shares XML references across tables. Resolve the raw values,
    # not rounded, localized fmt strings. Only retain samples for our four PIDs.
    toc = ET.parse(folder / "toc.xml").find("run")
    tables = [t.get("schema") for t in toc.findall("data/table")]
    start = datetime.fromisoformat(toc.findtext("info/summary/start-date")).timestamp()
    refs, markers, activity, power, thermal = {}, {}, defaultdict(dict), [], []
    fps, hitches = [], []
    charged = False
    for event, element in ET.iterparse(folder / "samples.xml", events=("start", "end")):
        if event == "start":
            if element.tag == "node":
                index = int(re.search(r"table\[(\d+)\]", element.get("xpath"))[1])
                table = tables[index - 1]
            continue
        if "id" in element.attrib:
            refs[element.get("id")] = element.get("fmt") if element.tag == "os-log-metadata" else element.text
        if element.tag != "row":
            continue
        v = [refs.get(c.get("ref") or c.get("id"), c.text) for c in element]
        element.clear()
        t = int(v[0]) / 1e9
        if table == "activity-monitor-process-live":
            # Xcode 27: cumulative time on core, physical footprint and idle
            # wakeups are counters/snapshots at the end of each sampling bucket.
            if v[4] in targets:
                end = round(t + int(v[3]) / 1e9, 5)
                activity[end][targets[v[4]]] = (int(v[7]) / 1e9, int(v[10]) / 2**20, int(v[18]))
        elif table == "PointsOfInterestEvents" and v[3:5] == ["dev.dpsk.anywhere", "DSHPhase"]:
            markers[v[5]] = t
        elif table == "SystemPowerLevel":
            power.append((t, float(v[2]), float(v[3])))
        elif table == "DeviceChargingState":
            charged = True
        elif table == "device-thermal-state-intervals":
            thermal.append(v[3])
        elif table == "core-animation-fps-estimate":
            fps.append((t, t + int(v[1]) / 1e9, float(v[2])))
        elif table == "hitches":
            hitches.append(t)
    return start, markers, activity, power, charged, thermal, fps, hitches


def frame_rows(events, times, fps, hitches):
    if not fps or fps[-1][1] < times["done"]:
        raise SystemExit("Missing or incomplete Core Animation recording.")
    rows = []
    for event in events:
        result = event["value"]
        if not isinstance(result, dict) or "gaps" not in result:
            continue
        name = event["phase"].removesuffix("-done")
        lo, hi = times[name], times[event["phase"]]
        gaps = result["gaps"]
        # Count only complete Core Animation buckets. Static frames need no update.
        rates = [rate for start, end, rate in fps if lo <= start and end <= hi]
        rows.append(dict(phase=name, intervals=len(gaps), raf_hz=1000 / stats.mean(gaps),
                         first_ms=gaps[0], p95_ms=sorted(gaps)[math.ceil(len(gaps) * .95) - 1],
                         max_ms=max(gaps), over_25_ms=sum(g > 25 for g in gaps),
                         over_50_ms=sum(g > 50 for g in gaps),
                         display_fps=stats.mean(rates) if rates else None, buckets=len(rates),
                         display_hitches=sum(lo <= t < hi for t in hitches)))
    return rows


def write_summary(folder, rows):
    with (folder / "summary.csv").open("w", newline="") as out:
        writer = csv.DictWriter(out, fieldnames=rows[0].keys())
        writer.writeheader()
        for row in rows:
            writer.writerow({k: round(v, 3) if isinstance(v, float) else v for k, v in row.items()})
    print((folder / "summary.csv").read_text())


def summarize(folder):
    pairs = [line.split() for line in (folder / "targets").read_text().splitlines()]
    targets = {pid: name.split(".")[-1] for pid, name in pairs}
    if len(pairs) != 4 or set(targets.values()) != {"DSH", "WebContent", "Networking", "GPU"}:
        raise SystemExit("Ambiguous process attribution. Inspect targets and the trace before retrying.")
    events = json.loads((folder / "events.json").read_text())
    if not events or events[-1]["phase"] != "done" or targets.get(str(events[0]["pid"])) != "DSH":
        raise SystemExit("Incomplete run or stale events. Check events.json and rerun in the foreground.")
    start, markers, activity, power, charged, thermal, fps, hitches = read_tables(folder, targets)
    times = {e["phase"]: e["time"] - start for e in events}
    if markers:
        offsets = [markers[key] - times[key] for key in markers.keys() & times.keys()]
        if not offsets or abs(stats.median(offsets)) > 2:
            raise SystemExit("Phase markers do not match the device log.")
        times = {key: markers.get(key, t + stats.median(offsets)) for key, t in times.items()}
    else:
        print("Using the device clock and trace start date without signposts.")
    if "drawer" in times:
        write_summary(folder, frame_rows(events, times, fps, hitches))
        return
    print("Power:", "charging — system rate unavailable" if charged else "battery",
          "thermal states:", sorted(set(thermal)))
    # Activity Monitor merges unchanged intervals for sleeping processes.
    # Carry their counters forward instead of dropping quiet samples.
    samples, current, last = [], {}, {}
    for t, row in sorted(activity.items()):
        current.update(row)
        last.update({key: t for key in row})
        if len(current) == len(targets):
            samples.append((t, current.copy()))
    if len(last) != len(targets) or min(last.values()) < times["done"] - 3:
        raise SystemExit("Recording ended early or a process exited. Check the trace.")
    rows = []
    for a, b in zip(events, events[1:]):
        name = a["phase"]
        if not name.startswith(("off-", "idle-", "web-")) and name not in ("load", "post-load"):
            continue
        if name.endswith("-done"):
            continue
        # Only whole intervals, excluding transition buckets on both sides.
        lo, hi = times[name] + 1, times[b["phase"]] - 1
        window = [(t, row) for t, row in samples if lo < t < hi]
        if len(window) < 2 or window[-1][0] - window[0][0] < (hi - lo) * 0.75:
            raise SystemExit(f"Missing process samples in {name}")
        secs = window[-1][0] - window[0][0]

        def rate(field, names=targets.values()):
            return sum(window[-1][1][k][field] - window[0][1][k][field] for k in names) / secs

        memory = [sum(p[1] for p in row.values()) for _, row in window]
        rates = [r for t, r, _ in power if lo < t < hi]
        throughput = None
        if name.startswith("web-") or name == "load":
            throughput = 4 * b["value"] / (b["uptime"] - a["uptime"])
        rows.append(dict(phase=name, seconds=secs, cpu_pct=100 * rate(0),
                         web_cpu_pct=100 * rate(0, ["WebContent"]), native_cpu_pct=100 * rate(0, ["DSH"]),
                         wakeups_s=rate(2), web_wakeups_s=rate(2, ["WebContent"]),
                         median_mib=stats.median(memory), max_mib=max(memory),
                         web_mib=stats.median(row["WebContent"][1] for _, row in window),
                         mib_per_s=throughput, cpu_ms_per_mib=1000 * rate(0) / throughput if throughput else None,
                         system_pct_per_hour=stats.mean(rates) if rates and any(rates) and not charged else None))
    for e in events:
        if e["phase"].startswith("ready-"):
            print(e["phase"], e["value"])
        if e["phase"] == "commands-done":
            print("Warm commands, median ms:", stats.median(e["value"]))
    write_summary(folder, rows)


if __name__ == "__main__":
    summarize(Path(sys.argv[1]))
