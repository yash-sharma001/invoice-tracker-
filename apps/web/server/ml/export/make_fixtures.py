"""Generate parity fixtures: inputs + the Python ml-service's outputs, for the
vitest suite in apps/web/server/ml/*.test.ts. Uses the ml-service code in
this repo (services/ml-service/app) and its model pickles.

    MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W):/repo" -w /svc/service \
        invoice-tracker-ml-service:latest \
        python /repo/apps/web/server/ml/export/make_fixtures.py

Writes apps/web/server/ml/__fixtures__/{delay,duplicate,fuzz}.json
"""

from __future__ import annotations

import json
import os
import random
import sys
from datetime import date, timedelta
from pathlib import Path

REPO = Path(__file__).resolve().parents[5]
SVC = REPO / "services" / "ml-service"
os.environ["DELAY_MODEL_PATH"] = str(SVC / "models" / "delay_model.pkl")
os.environ["DUPLICATE_MODEL_PATH"] = str(SVC / "models" / "duplicate_model.pkl")
sys.path.insert(0, str(SVC))

import numpy as np  # noqa: E402
import shap  # noqa: E402
from rapidfuzz import fuzz  # noqa: E402

from app import delay as delay_mod  # noqa: E402
from app import duplicates as dup_mod  # noqa: E402
from app.dup_features import pair_features  # noqa: E402
from app.features import assemble_features, vendor_ontime_rate  # noqa: E402

OUT = Path(__file__).resolve().parents[1] / "__fixtures__"
COMPANY = "00000000-0000-0000-0000-00000000c0de"  # no per-company model -> bootstrap
DEPTS = ["Procurement", "IT", "Facilities", "Marketing", "Logistics", "HR", "", "Sales"]
rnd = random.Random(20261204)


def iso(d: date) -> str:
    return d.isoformat()


def uid(n: int) -> str:
    return f"00000000-0000-4000-8000-{n:012d}"


def shap_row(est, x_row: np.ndarray) -> list[float]:
    sv = np.asarray(shap.TreeExplainer(est).shap_values(x_row)).reshape(-1, x_row.shape[1])[0]
    return [float(v) for v in sv]


# ---------------------------------------------------------------- delay -----

def paid_history(n: int, late_bias: float) -> list[dict]:
    rows = []
    for _ in range(n):
        due = date(2026, 1, 1) + timedelta(days=rnd.randint(0, 300))
        r = rnd.random()
        if r < 0.08:
            rows.append({"due_date": iso(due), "paid_at": None})  # paid, no payment row
            continue
        delta = rnd.randint(1, 40) if rnd.random() < late_bias else -rnd.randint(0, 10)
        paid = due + timedelta(days=delta)
        rows.append({"due_date": iso(due), "paid_at": f"{iso(paid)}T{rnd.randint(0, 23):02d}:15:00.000Z"})
    return rows


def delay_cases() -> list[dict]:
    model = delay_mod._load_model(COMPANY)
    names = model["feature_names"]
    cases = []
    for i in range(40):
        amount = round(rnd.choice([rnd.uniform(50, 2000), rnd.uniform(2000, 80000), rnd.uniform(80000, 900000)]), 2)
        if i == 0:
            amount = 0.0
        tax = round(amount * rnd.choice([0, 0.05, 0.12, 0.18, 0.28]), 2) if i % 7 else 0.0
        inv_date = date(2026, 1, 1) + timedelta(days=rnd.randint(0, 330))
        inv = {
            "id": uid(1000 + i),
            "amount": f"{amount:.2f}",
            "tax_amount": f"{tax:.2f}" if i % 9 else None,
            "department": rnd.choice(DEPTS),
            "invoice_date": iso(inv_date),
            "po_id": uid(9000 + i) if rnd.random() < 0.4 else None,
            "direction": "receivable" if i % 5 else "payable",
        }
        hist = paid_history(rnd.choice([0, 1, 3, 6, 12]), rnd.random())
        out = delay_mod.predict_delay(inv, hist, COMPANY)
        feats = assemble_features(
            vendor_ontime_rate=vendor_ontime_rate(hist),
            amount=float(inv["amount"]),
            department=str(inv.get("department") or ""),
            approval_chain_length=0,
            invoice_day_of_month=inv_date.day,
            tax_amount=float(inv.get("tax_amount") or 0),
            po_matched=bool(inv.get("po_id")),
            is_receivable=inv["direction"] == "receivable",
        )
        x = np.array([[feats[n] for n in names]], dtype=float)
        cases.append({
            "invoice": inv,
            "paid_history": hist,
            "features": [feats[n] for n in names],
            "prob": float(model["clf"].predict_proba(x)[0, 1]),
            "reg": float(model["reg"].predict(x)[0]),
            "shap": shap_row(model["clf"], x),
            "python": out,
        })
    return cases


def delay_vectors() -> list[dict]:
    """Raw feature vectors (incl. approval_chain_length != 0, values sitting
    exactly on split thresholds) — model-level parity, independent of the
    feature pipeline."""
    model = delay_mod._load_model(COMPANY)
    names = model["feature_names"]
    booster = json.loads((Path(__file__).resolve().parents[1] / "models" / "delay.json").read_text())
    thr = [(n_f, t) for tr in booster["clf"]["trees"][:15] for n_f, t, l in zip(tr["f"], tr["t"], tr["l"]) if l != -1]
    rows = []
    for i in range(120):
        dept = rnd.randrange(6)
        v = [
            rnd.random(), np.log1p(rnd.uniform(0, 900000)), float(rnd.randint(0, 5)), float(rnd.randint(1, 31)),
            rnd.choice([0, 0.05, 0.18, rnd.random() * 0.3]), float(rnd.random() < 0.5), float(rnd.random() < 0.7),
            *[1.0 if d == dept else 0.0 for d in range(6)],
        ]
        if i < len(thr):
            f, t = thr[i]
            v[f] = t
        rows.append(v)
    x = np.array(rows, dtype=float)
    probs = model["clf"].predict_proba(x)[:, 1]
    regs = model["reg"].predict(x)
    sv = np.asarray(shap.TreeExplainer(model["clf"]).shap_values(x)).reshape(-1, len(names))
    return [
        {"x": [float(a) for a in rows[i]], "prob": float(probs[i]), "reg": float(regs[i]), "shap": [float(a) for a in sv[i]]}
        for i in range(len(rows))
    ]


# ------------------------------------------------------------ duplicates ----

def mutate_number(num: str) -> str:
    return rnd.choice([
        lambda s: s.replace("-", ""),
        lambda s: s.lower(),
        lambda s: s + "A",
        lambda s: s[:-1] + str((int(s[-1]) + 1) % 10) if s[-1].isdigit() else s + "1",
        lambda s: " ".join(reversed(s.split("-"))),
        lambda s: "REV-" + s,
        lambda s: s,
    ])(num)


def make_inv(n: int, base: dict | None = None, *, clone: bool = False) -> dict:
    if base is None:
        d = date(2026, 1, 1) + timedelta(days=rnd.randint(0, 300))
        amt = round(rnd.uniform(100, 250000), 2)
        return {
            "id": uid(n),
            "invoice_number": f"INV-{rnd.randint(2024, 2026)}-{rnd.randint(1, 9999):04d}",
            "amount": f"{amt:.2f}",
            "tax_amount": f"{round(amt * rnd.choice([0, 0.05, 0.18]), 2):.2f}",
            "po_id": uid(50000 + rnd.randint(0, 5)) if rnd.random() < 0.5 else None,
            "invoice_date": iso(d),
            "department": rnd.choice(DEPTS[:6]),
        }
    if clone:
        return {**base, "id": uid(n)}
    d = date.fromisoformat(base["invoice_date"]) + timedelta(days=rnd.choice([0, 0, 1, 3, 12, 45, 90]))
    amt = float(base["amount"]) * rnd.choice([1, 1, 1.001, 1.03, 0.5])
    return {
        "id": uid(n),
        "invoice_number": mutate_number(base["invoice_number"]),
        "amount": f"{amt:.2f}",
        "tax_amount": base["tax_amount"] if rnd.random() < 0.7 else "0.00",
        "po_id": base["po_id"] if rnd.random() < 0.7 else None,
        "invoice_date": iso(d),
        "department": base["department"] if rnd.random() < 0.8 else rnd.choice(DEPTS),
    }


def dup_pairs() -> list[dict]:
    model = dup_mod._load_model(COMPANY)
    names = model["feature_names"]
    pairs = []
    for i in range(50):
        a = make_inv(100 + i)
        if i % 3 == 0:
            b = make_inv(200 + i, a, clone=True)  # clear duplicate
        elif i % 3 == 1:
            b = make_inv(200 + i, a)  # near duplicate
        else:
            b = make_inv(200 + i)  # unrelated
        if i == 4:
            a["invoice_number"] = ""  # empty-number edge case
            b["invoice_number"] = ""
        if i == 5:
            a["tax_amount"] = None
        f = pair_features(a, b)
        x = np.array([[f[n] for n in names]], dtype=float)
        pairs.append({
            "a": a, "b": b,
            "features": {k: float(v) for k, v in f.items()},
            "prob": float(model["clf"].predict_proba(x)[0, 1]),
            "shap": shap_row(model["clf"], x),
        })
    return pairs


def match_dict(m) -> dict | None:
    if not m:
        return None
    return {
        "matched_invoice_id": m.matched_invoice_id,
        "confidence_score": m.confidence_score,
        "method": m.method,
        "reason": m.reason,
        "explanation": m.explanation,
    }


def detect_scenarios() -> list[dict]:
    out = []
    for i in range(30):
        cand = make_inv(3000 + i * 10)
        existing = []
        kind = i % 5
        for j in range(rnd.randint(0, 4)):
            existing.append(make_inv(3001 + i * 10 + j, cand) if rnd.random() < 0.5 else make_inv(3001 + i * 10 + j))
        if kind in (0, 1):
            existing.append(make_inv(3009 + i * 10, cand, clone=True))  # exact re-entry
        if kind == 2:
            far = make_inv(3008 + i * 10, cand, clone=True)
            far["invoice_date"] = iso(date.fromisoformat(cand["invoice_date"]) + timedelta(days=61))
            existing.append(far)  # identical but > MAX_DAY_GAP
        if kind == 3 and i % 2:
            existing.append({**cand})  # the invoice itself (same id) must be skipped
        if kind == 1 and cand["po_id"]:
            other_po = make_inv(3007 + i * 10, cand, clone=True)
            other_po["po_id"] = uid(77777)
            existing.append(other_po)  # identical but a different PO -> gate fails
        rnd.shuffle(existing)
        out.append({
            "candidate": cand,
            "existing": existing,
            "python": match_dict(dup_mod.detect(cand, existing, COMPANY)),
        })
    return out


def dup_vectors() -> list[dict]:
    model = dup_mod._load_model(COMPANY)
    names = model["feature_names"]
    rows = []
    for _ in range(120):
        exact_num = rnd.random() < 0.5
        rows.append([
            rnd.choice([0.0, rnd.random() * 0.05, rnd.random()]), float(rnd.random() < 0.5), rnd.choice([0.0, rnd.random()]),
            float(rnd.choice([0, 1, 2, 5, 20, 45, 60])), float(rnd.random() < 0.6),
            1.0 if exact_num else rnd.random(), 1.0 if exact_num else rnd.random(), 1.0 if exact_num else rnd.random(),
            0.0 if exact_num else float(rnd.randint(0, 4)), float(exact_num),
            float(rnd.random() < 0.3), float(rnd.random() < 0.5), float(rnd.random() < 0.7),
        ])
    x = np.array(rows, dtype=float)
    probs = model["clf"].predict_proba(x)[:, 1]
    sv = np.asarray(shap.TreeExplainer(model["clf"]).shap_values(x)).reshape(-1, len(names))
    return [{"x": rows[i], "prob": float(probs[i]), "shap": [float(a) for a in sv[i]]} for i in range(len(rows))]


def fuzz_cases() -> list[dict]:
    pairs = [
        ("", ""), ("", "INV-1"), ("INV-1", ""), ("INV-001", "INV-001"), ("INV-001", "INV001"),
        ("INV-001", "inv-001"), ("INV-2025-0042", "2025-0042"), ("INV-2025-0042", "INV-2025-0043"),
        ("A B C", "C B A"), ("abc", "xabcx"), ("hello world", "world hello"), ("  INV 12 ", "INV 12"),
        ("REV-INV-2026-1234", "INV-2026-1234"), ("ab", "ba"), ("aaaa", "aa"), ("short", "a much longer string"),
        ("0042", "INV-2025-0042"), ("2026 INV", "INV-2026"), ("x", "x"), ("Ünïcödé-1", "Unicode-1"),
    ]
    for _ in range(60):
        a = f"INV-{rnd.randint(2024, 2026)}-{rnd.randint(1, 9999):04d}"
        pairs.append((a, mutate_number(a)))
        pairs.append((a, f"{rnd.choice(['INV', 'BILL', 'inv'])}{rnd.choice(['-', '/', ' ', ''])}{rnd.randint(1, 99999)}"))
    return [
        {"a": a, "b": b, "ratio": fuzz.ratio(a, b), "partial": fuzz.partial_ratio(a, b),
         "token_sort": fuzz.token_sort_ratio(a, b)}
        for a, b in pairs
    ]


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    delay = {"company": COMPANY, "cases": delay_cases(), "vectors": delay_vectors()}
    dup = {"company": COMPANY, "pairs": dup_pairs(), "scenarios": detect_scenarios(), "vectors": dup_vectors()}
    for name, obj in (("delay.json", delay), ("duplicate.json", dup), ("fuzz.json", {"cases": fuzz_cases()})):
        (OUT / name).write_text(json.dumps(obj, indent=1) + "\n")
    n_match = sum(1 for s in dup["scenarios"] if s["python"])
    print(f"delay: {len(delay['cases'])} cases + {len(delay['vectors'])} vectors | "
          f"duplicate: {len(dup['pairs'])} pairs, {len(dup['scenarios'])} scenarios ({n_match} flagged), "
          f"{len(dup['vectors'])} vectors")


if __name__ == "__main__":
    main()
