/**
 * [INPUT]: depends on zustand for reactive flag reads; localStorage for per-install persistence; stopDub from ./dub
 *          when the dubbing lab is turned off mid-playback.
 * [OUTPUT]: exports type LabKey, useLab, isLabOn, setLab, toggleLab.
 * [POS]: local feature-flag gate for unfinished or high-cost features (currently AI 配音). All flags default to off
 *        so releases stay clean for regular users while the owner can toggle them in-app (Settings › About, 5 taps
 *        on the SubCast icon) without maintaining a separate git branch.
 * [PROTOCOL]: Update this header on change, then check docs/ARCHITECTURE.md
 */
import { create } from "zustand";
import { stopDub } from "./dub";

export type LabKey = "dub";

const KEY = "subcast.labs.v1";

function load(): Record<LabKey, boolean> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>;
    return { dub: raw.dub === true };
  } catch {
    return { dub: false };
  }
}

function save(flags: Record<LabKey, boolean>) {
  try {
    localStorage.setItem(KEY, JSON.stringify(flags));
  } catch {
    // Storage disabled or full: keep the in-memory toggle for this session.
  }
}

const useLabs = create<Record<LabKey, boolean>>(() => load());

/** Reactive read of a single lab flag. */
export const useLab = (key: LabKey): boolean => useLabs((s) => s[key]);

/** Non-reactive read of a single lab flag. */
export const isLabOn = (key: LabKey): boolean => useLabs.getState()[key];

/** Sets a lab flag, persists it locally, and tears down active state when disabled. */
export function setLab(key: LabKey, on: boolean): boolean {
  const next = { ...useLabs.getState(), [key]: on };
  useLabs.setState(next);
  save(next);
  if (key === "dub" && !on) stopDub();
  return on;
}

/** Flips a lab flag and returns its new state. */
export function toggleLab(key: LabKey): boolean {
  return setLab(key, !isLabOn(key));
}
