"""
build_catalog.py

Build docs/data/actuators.json from the actuator catalog of the Draft project
(https://arxiv.org/abs/2609.38405). The hand-maintained YAML in
`<draft>/datasets/actuators/data/` is the source of truth; this script only reads it,
normalizes units, and copies the fitted trends the site uses. Actuators that Draft does not have come from
docs/data/additions.yaml.

Usage:
    uv run --no-project --with pyyaml python docs/build_catalog.py /path/to/draft
"""

import argparse
import json
import math
import re
from pathlib import Path

import yaml

CATEGORY_FILES = {"qdd": "QDD", "midgear": "MidGear", "harmonic": "Harmonic"}

# Rotor inertia units accepted by the catalog, as factors to kg·m².
INERTIA_UNITS = {"g.cm2": 1e-7, "kg.cm2": 1e-4, "g.mm2": 1e-9, "kg.m2": 1.0}

# Draft's notes use British spelling; the site uses US spelling.
US_SPELLINGS = {"catalogue": "catalog", "catalogued": "cataloged", "catalogues": "catalogs"}

# Vendors whose actuators this library drives, with the bus class and the model string it expects.
DRIVERS = {
    "Damiao": ("DamiaoBus", lambda name: name.split("-2EC")[0].lower()),
    "ZeroErr": ("ERobBus", lambda name: name.replace(" ", "")),
    "RobStride": ("RobstrideBus", lambda name: "rs-" + name[2:]),
}

RPM_TO_RAD_S = 2 * math.pi / 60

ADDITIONS_YAML = Path(__file__).parent / "data" / "additions.yaml"


def slugify(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def us_spelling(text: str | None) -> str | None:
    """Replace the British spellings in US_SPELLINGS, keeping a leading capital."""
    if not text:
        return text

    def replace(match: re.Match) -> str:
        word = match.group(0)
        us = US_SPELLINGS[word.lower()]
        return us.capitalize() if word[0].isupper() else us

    return re.sub(r"\b(" + "|".join(US_SPELLINGS) + r")\b", replace, text, flags=re.IGNORECASE)


def rotor_inertia_kgm2(row: dict) -> float | None:
    """Motor-side rotor inertia in kg·m², or None when not published.

    Vendors that quote the value at the output (`kind: output`) already include the N² factor,
    so it is divided out. Without a gear ratio such a value cannot be used.
    """
    block = row.get("rotor_inertia")
    if not block:
        return None
    value = float(block["value"]) * INERTIA_UNITS[block["unit"]]
    if block["kind"] == "output":
        if not row.get("gear"):
            return None
        value /= float(row["gear"]) ** 2
    return value


def build_actuator(row: dict, category: str, inactive: dict[str, str]) -> dict:
    if row.get("no_load_rpm") is not None:
        speed_rad_s = float(row["no_load_rpm"]) * RPM_TO_RAD_S
    else:
        speed_rad_s = float(row["omega_NL_rad_s"])
    torque = float(row["tau_peak_Nm"])

    # Peak power: the vendor's published mechanical peak if any, else the peak of a linear
    # torque-speed curve, tau * omega / 4 (the Draft catalog rule).
    published_power = row.get("P_peak_W")
    peak_power = float(published_power) if published_power is not None else torque * speed_rad_s / 4

    vendor = row["vendor"]
    driver, driver_model = None, None
    if vendor in DRIVERS:
        driver, to_model = DRIVERS[vendor]
        driver_model = to_model(row["name"])

    block = row.get("rotor_inertia") or {}
    return {
        "id": slugify(row["name"]),
        "name": row["name"],
        "vendor": "CubeMars" if vendor == "CubeMars/T-Motor" else vendor,
        "category": category,
        "peak_torque_nm": torque,
        "mass_kg": float(row["mass_kg"]),
        "no_load_speed_rpm": round(speed_rad_s / RPM_TO_RAD_S, 3),
        "peak_power_w": round(peak_power, 2),
        "peak_power_published": published_power is not None,
        "gear_ratio": float(row["gear"]) if row.get("gear") is not None else None,
        "outer_diameter_mm": float(row["OD_mm"]),
        "length_mm": float(row["L_mm"]),
        "rotor_inertia_kgm2": rotor_inertia_kgm2(row),
        "rotor_inertia_published": (
            {"value": block["value"], "unit": block["unit"], "kind": block["kind"]} if block else None
        ),
        "geared_inrunner": bool(row.get("geared_inrunner")),
        "fitted": row["name"] not in inactive,
        "status_note": us_spelling(inactive.get(row["name"])),
        "driver": driver,
        "driver_model": driver_model,
        "notes": us_spelling(row.get("notes") or ""),
        "checked": str(row["checked"]) if row.get("checked") else None,
        "source_url": row.get("source"),
    }


def build_additions() -> list[dict]:
    """The actuators of additions.yaml, marked as outside the fitted trends."""
    actuators = []
    for row in yaml.safe_load(ADDITIONS_YAML.read_text())["actuators"]:
        note = f"{row['vendor']}, cataloged {row['checked']}, after the paper; outside its fitted population"
        actuators.append(build_actuator(row, row["category"], {row["name"]: note}))
    return actuators


def build_trends(trends: dict) -> dict:
    """The fitted relations the site evaluates, copied from Draft's actuator_trends.json."""
    mass = trends["mass_trend"]
    speed = trends["raw_fits"]["speed_vs_gear"]
    geometry = trends["geometry_trend"]
    return {
        "mass": {"coef": mass["coef"], "torque_exp": mass["tau_exp"], "r2": mass["r2"], "n": mass["n"]},
        "speed": {"coef": speed["coef"], "gear_exp": speed["exp"], "r2": speed["r2"], "n": speed["n"]},
        "volume": {
            "coef_m3": geometry["volume_coef_m3"],
            "torque_exp": geometry["volume_tau_exp"],
            "gear_exp": geometry["volume_gear_exp"],
            "r2": geometry["r2_volume"],
        },
        "aspect": {
            "coef": geometry["q_coef"],
            "torque_exp": geometry["q_tau_exp"],
            "gear_exp": geometry["q_gear_exp"],
            "r2": geometry["q_r2"],
        },
        "rotor_inertia": {
            "k_areal_kgm2": trends["inertia_trend"]["k_areal_kg_m2"],
            "r2": trends["inertia_trend"]["r2"],
        },
        "frontier": trends["frontier"],
    }


def main(draft_root: Path, output: Path) -> None:
    data_dir = draft_root / "datasets" / "actuators" / "data"
    active_flags = json.loads((data_dir / "active_flags.json").read_text())
    inactive = active_flags["inactive"]
    trends = json.loads((draft_root / "src" / "draft" / "trends" / "data" / "actuator_trends.json").read_text())

    actuators = []
    for stem, category in CATEGORY_FILES.items():
        rows = yaml.safe_load((data_dir / "actuators" / f"{stem}.yaml").read_text())["actuators"]
        actuators += [build_actuator(row, category, inactive) for row in rows]
    actuators += build_additions()

    ids = [actuator["id"] for actuator in actuators]
    assert len(ids) == len(set(ids)), "actuator names must give unique ids"

    catalog = {
        "source": {
            "title": "Draft: A Parametric Tool for Robot Design Exploration",
            "url": "https://arxiv.org/abs/2609.38405",
            "license": "MIT",
            "updated": active_flags["updated"],
        },
        "trends": build_trends(trends),
        "actuators": actuators,
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(catalog, indent=1, ensure_ascii=False) + "\n")
    print(f"Wrote {len(actuators)} actuators to {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("draft_root", type=Path, help="path to a checkout of the Draft repository")
    parser.add_argument("--output", type=Path, default=Path(__file__).parent / "data" / "actuators.json")
    args = parser.parse_args()
    main(args.draft_root, args.output)
