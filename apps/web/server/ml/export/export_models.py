"""Export the ml-service XGBoost pickles to compact JSON for the TypeScript
scorer in apps/web/server/ml/.

Run inside the ml-service image (has xgboost/sklearn/shap), from the repo root
with Git Bash:

    MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W):/repo" -w /svc/service \
        invoice-tracker-ml-service:latest \
        python /repo/apps/web/server/ml/export/export_models.py

Reads  services/ml-service/models/{delay,duplicate}_model.pkl
Writes apps/web/server/ml/models/{delay,duplicate}.json

Per booster we keep only the trees predict_proba / predict / shap actually use
(the first best_iteration+1 — early stopping), and per tree five flat arrays:
  l, r  child node ids (-1 = leaf)
  f     split feature index
  t     split threshold (internal node) or leaf value (leaf) — float32, shortest repr
  c     cover / sum_hessian (only for boosters that need TreeSHAP)
Splits are `x < t` -> left, compared in float32 (as XGBoost does). No missing
values ever reach the model (features are always finite), so default_left is
not exported.
"""

from __future__ import annotations

import json
import math
import pickle
import sys
from pathlib import Path

import numpy as np
import xgboost as xgb

REPO = Path(__file__).resolve().parents[5]
MODELS_IN = REPO / "services" / "ml-service" / "models"
MODELS_OUT = Path(__file__).resolve().parents[1] / "models"


def f32(v: float) -> float:
    """Shortest decimal that round-trips to the same float32."""
    return float(str(np.float32(v)))


def _base_score(booster: xgb.Booster) -> float:
    cfg = json.loads(booster.save_config())
    raw = cfg["learner"]["learner_model_param"]["base_score"]
    return float(str(raw).strip("[]"))


def export_booster(est, with_cover: bool) -> dict:
    booster = est.get_booster()
    n_trees = est.best_iteration + 1 if getattr(est, "best_iteration", None) is not None else booster.num_boosted_rounds()
    cfg = json.loads(booster.save_config())
    objective = cfg["learner"]["objective"]["name"]
    base = _base_score(booster)
    if objective == "binary:logistic":
        base_margin = math.log(base / (1 - base))
    elif objective == "reg:squarederror":
        base_margin = base
    else:
        raise SystemExit(f"unsupported objective {objective}")

    raw = json.loads(booster.save_raw("json"))
    gb = raw["learner"]["gradient_booster"]
    trees_json = gb["model"]["trees"][:n_trees]
    if any(t != 0 for t in gb["model"]["tree_info"][:n_trees]):
        raise SystemExit("multi-class / multi-target trees are not supported")

    trees = []
    for t in trees_json:
        if any(st != 0 for st in t["split_type"]):
            raise SystemExit("categorical splits are not supported")
        tree = {
            "l": [int(v) for v in t["left_children"]],
            "r": [int(v) for v in t["right_children"]],
            "f": [int(v) if l != -1 else 0 for v, l in zip(t["split_indices"], t["left_children"])],
            "t": [f32(v) for v in t["split_conditions"]],
        }
        if with_cover:
            tree["c"] = [f32(v) for v in t["sum_hessian"]]
        trees.append(tree)
    return {"objective": objective, "base_margin": base_margin, "trees": trees}


# ---- a reference evaluator over the exported JSON, to self-check the export --

def _eval_margin(b: dict, x: np.ndarray) -> np.ndarray:
    out = np.full(len(x), b["base_margin"], dtype=float)
    for row_i, row in enumerate(x):
        row32 = row.astype(np.float32)
        s = 0.0
        for t in b["trees"]:
            n = 0
            while t["l"][n] != -1:
                n = t["l"][n] if row32[t["f"][n]] < np.float32(t["t"][n]) else t["r"][n]
            s += t["t"][n]
        out[row_i] += s
    return out


def _check(est, b: dict, n_feat: int, logistic: bool) -> float:
    rng = np.random.default_rng(7)
    x = np.column_stack([rng.normal(0, 3, 400) if i % 2 else rng.random(400) * 40 for i in range(n_feat)])
    # also probe exact split thresholds (tests the strict `<` comparison)
    probes = []
    for t in b["trees"][:20]:
        for n, l in enumerate(t["l"]):
            if l != -1:
                row = rng.random(n_feat) * 10
                row[t["f"][n]] = t["t"][n]
                probes.append(row)
    x = np.vstack([x, np.array(probes)])
    mine = _eval_margin(b, x)
    if logistic:
        ref = est.predict_proba(x)[:, 1]
        mine = 1 / (1 + np.exp(-mine))
    else:
        ref = est.predict(x)
    return float(np.max(np.abs(mine - ref)))


def main() -> None:
    MODELS_OUT.mkdir(parents=True, exist_ok=True)

    with open(MODELS_IN / "delay_model.pkl", "rb") as fh:
        delay = pickle.load(fh)
    with open(MODELS_IN / "duplicate_model.pkl", "rb") as fh:
        dup = pickle.load(fh)

    n = len(delay["feature_names"])
    delay_out = {
        "model": "delay",
        "version": delay["version"],
        "trained_at": delay.get("trained_at"),
        "n_rows": delay.get("n_rows"),
        "metrics": delay.get("metrics", {}),
        "feature_names": list(delay["feature_names"]),
        "clf": export_booster(delay["clf"], with_cover=True),
        "reg": export_booster(delay["reg"], with_cover=False),
    }
    err_c = _check(delay["clf"], delay_out["clf"], n, True)
    err_r = _check(delay["reg"], delay_out["reg"], n, False)

    m = len(dup["feature_names"])
    dup_out = {
        "model": "duplicate",
        "version": dup["version"],
        "trained_at": dup.get("trained_at"),
        "n_rows": dup.get("n_rows"),
        "threshold": float(dup.get("threshold", 0.5)),
        "metrics": dup.get("metrics", {}),
        "feature_names": list(dup["feature_names"]),
        "clf": export_booster(dup["clf"], with_cover=True),
    }
    err_d = _check(dup["clf"], dup_out["clf"], m, True)

    print(f"self-check max abs err: delay clf {err_c:.2e}, delay reg {err_r:.2e}, dup clf {err_d:.2e}")
    if max(err_c, err_d) > 1e-5 or err_r > 1e-3:
        sys.exit("export self-check failed")

    for name, obj in (("delay.json", delay_out), ("duplicate.json", dup_out)):
        path = MODELS_OUT / name
        path.write_text(json.dumps(obj, separators=(",", ":")) + "\n")
        print(f"wrote {path} ({path.stat().st_size / 1024:.1f} KiB, {len(obj['clf']['trees'])} clf trees"
              + (f", {len(obj['reg']['trees'])} reg trees" if "reg" in obj else "") + ")")


if __name__ == "__main__":
    main()
