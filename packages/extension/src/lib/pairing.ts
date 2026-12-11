import { derivePairing, getTimezone } from "@chromanche/shared";

export interface Pairing {
  token: string;
  port: number;
  /** Values the MCP server derives on its own (timezone + OS). */
  derived: { token: string; port: number };
  /** Token and/or port come from the user's override in chrome.storage.local. */
  overridden: { token: boolean; port: boolean };
}

/**
 * Effective token + port: the user's override (Settings → "Advanced — override
 * pairing", needed under WSL or with CHROMANCHE_TOKEN/CHROMANCHE_PORT) wins over
 * the derived pair.
 */
export async function resolvePairing(): Promise<Pairing> {
  const info = await chrome.runtime.getPlatformInfo();
  const derived = await derivePairing({ timezone: getTimezone(), platform: info.os });
  const { token: overrideToken, port: overridePort } = await chrome.storage.local.get(["token", "port"]);
  const tokenOverridden = typeof overrideToken === "string" && overrideToken.length >= 8;
  const portOverridden = typeof overridePort === "number" && overridePort > 0 && overridePort < 65536;
  return {
    token: tokenOverridden ? overrideToken : derived.token,
    port: portOverridden ? overridePort : derived.port,
    derived,
    overridden: { token: tokenOverridden, port: portOverridden },
  };
}
