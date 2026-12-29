"use client";

import { useCallback, useEffect, useState } from "react";
import { DEFAULT_HARDWARE, loadHardware, saveHardware, type HardwareConfig } from "@/lib/hardware/config";

/** This till's printer and scale setup. Read after mount: it lives in the browser. */
export function useHardware() {
  const [config, setConfig] = useState<HardwareConfig>(DEFAULT_HARDWARE);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage is unavailable during server rendering
    setConfig(loadHardware());
  }, []);
  const update = useCallback(<K extends keyof HardwareConfig>(section: K, patch: Partial<HardwareConfig[K]>) => {
    const next = loadHardware();
    next[section] = { ...next[section], ...patch };
    saveHardware(next);
    setConfig(next);
  }, []);
  return [config, update] as const;
}
