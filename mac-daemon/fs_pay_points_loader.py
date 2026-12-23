#!/usr/bin/env python3
"""
First Shift Monday Points & Pay Sign-Off — Apricot row loader (used by monday-pay-signoff.js).

Reads ONLY two sheets from the Apricot export and ONLY whitelisted, non-PII columns:
  * "Points - Rows" (or "First Shift Points - Rows"): Record ID, First, Last, center, Date, Points
  * "Enrollments and Exits - Rows": Record ID, First, Last, program, start date, end date, center

It never opens "Bio Info - Rows" and never emits SSN, DOB, phone, email or street address.
Output: one JSON line on stdout: {"ok": true, "xlsx": "...", "points": [...], "enrollments": [...]}.
Dates are emitted as YYYY-MM-DD (or "" when unparseable). Aggregation happens in JS.

Usage: python3 -I fs_pay_points_loader.py --xlsx <path> [--start YYYY-MM-DD --end YYYY-MM-DD]
"""

import argparse
import json
import sys
from datetime import date, datetime, timedelta

CENTER_COL = "At which Turn90 Center is the client..."
POINT_SHEETS = ["Points - Rows", "First Shift Points - Rows"]
ENROLL_SHEETS = ["Enrollments and Exits - Rows"]


def norm_str(val):
    if val is None:
        return ""
    if isinstance(val, float) and val.is_integer():
        val = int(val)
    s = str(val).strip()
    return "" if s in ("None", "--") else s


def parse_date(val):
    if val is None:
        return None
    if isinstance(val, datetime):
        return val.date()
    if isinstance(val, date):
        return val
    s = str(val).strip()
    if not s or s in ("--", "None", "N/A", "null"):
        return None
    for fmt in ("%m/%d/%Y", "%Y-%m-%d", "%m-%d-%Y", "%m/%d/%y", "%Y/%m/%d"):
        try:
            return datetime.strptime(s[:10], fmt).date()
        except ValueError:
            continue
    return None


def iso(val):
    d = parse_date(val)
    return d.isoformat() if d else ""


def norm_center(val):
    s = norm_str(val)
    low = s.lower()
    if not s:
        return ""
    if "charleston" in low or low == "chs":
        return "Charleston"
    if "columbia" in low or low == "col":
        return "Columbia"
    if "spartanburg" in low or low == "spb":
        return "Spartanburg"
    return s


def read_rows(wb, candidates, wanted):
    name = next((n for n in candidates if n in wb.sheetnames), None)
    if not name:
        return []
    it = wb[name].iter_rows(values_only=True)
    try:
        headers = [norm_str(h) for h in next(it)]
    except StopIteration:
        return []
    idx = {h: i for i, h in enumerate(headers) if h in wanted}
    out = []
    for row in it:
        if not any(c is not None and str(c).strip() != "" for c in row):
            continue
        out.append({h: (row[i] if i < len(row) else None) for h, i in idx.items()})
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--xlsx", required=True)
    ap.add_argument("--start", default=None, help="Only emit point rows on/after this date")
    ap.add_argument("--end", default=None, help="Only emit point rows on/before this date")
    args = ap.parse_args(argv)
    try:
        import openpyxl
    except ImportError:
        print(json.dumps({"ok": False, "error": "openpyxl is not installed"}))
        return 2
    try:
        wb = openpyxl.load_workbook(args.xlsx, read_only=True, data_only=True)
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"Could not open workbook: {e}"}))
        return 2

    start = date.fromisoformat(args.start) if args.start else None
    end = date.fromisoformat(args.end) if args.end else None
    # Pad the points window a little so the JS side can still validate the week boundaries.
    if start:
        start -= timedelta(days=3)
    if end:
        end += timedelta(days=3)

    points = []
    for r in read_rows(wb, POINT_SHEETS, {"Record ID", "First", "Last", CENTER_COL, "Date", "Points"}):
        d = parse_date(r.get("Date"))
        if start and (not d or d < start):
            continue
        if end and (not d or d > end):
            continue
        try:
            pts = int(float(r.get("Points") or 0))
        except (TypeError, ValueError):
            pts = 0
        points.append({
            "record_id": norm_str(r.get("Record ID")),
            "name": f"{norm_str(r.get('First'))} {norm_str(r.get('Last'))}".strip(),
            "center": norm_center(r.get(CENTER_COL)),
            "date": d.isoformat() if d else "",
            "points": pts,
        })

    enrollments = []
    wanted = {
        "Record ID",
        "First",
        "Last",
        "Which Program?",
        "Program Enrollment:",
        "Enrollment Start Date:",
        "Date enrollment ended:",
        "How did the client exit Reentry Nav or...",
        CENTER_COL,
    }
    for r in read_rows(wb, ENROLL_SHEETS, wanted):
        prog = norm_str(r.get("Program Enrollment:")) or norm_str(r.get("Which Program?"))
        if "first shift" not in prog.lower():
            continue
        enrollments.append({
            "record_id": norm_str(r.get("Record ID")),
            "name": f"{norm_str(r.get('First'))} {norm_str(r.get('Last'))}".strip(),
            "center": norm_center(r.get(CENTER_COL)),
            "start_date": iso(r.get("Enrollment Start Date:")),
            "end_date": iso(r.get("Date enrollment ended:")),
            "exit_reason": norm_str(r.get("How did the client exit Reentry Nav or...")) or "Unspecified",
        })

    print(json.dumps({"ok": True, "xlsx": args.xlsx, "points": points, "enrollments": enrollments}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
