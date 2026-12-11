import { getProfileIdentity } from "../lib/identity.js";
import { resolvePairing } from "../lib/pairing.js";

/**
 * Settings drawer: profile label + pairing override. Same behaviour as the
 * former toolbar popup — values live in chrome.storage.local, and the service
 * worker reconnects whenever token / port / profileLabel change.
 */
export interface SettingsElements {
  status: HTMLElement;
  pairing: HTMLElement;
  profileLabel: HTMLInputElement;
  saveLabel: HTMLButtonElement;
  port: HTMLInputElement;
  token: HTMLInputElement;
  save: HTMLButtonElement;
  clear: HTMLButtonElement;
  message: HTMLElement;
}

/** Validate the override form. Returns what to store, or an error for the user. */
export function parseOverride(tokenRaw: string, portRaw: string): { updates: { token?: string; port?: number } } | { error: string } {
  const token = tokenRaw.trim();
  const portStr = portRaw.trim();
  const updates: { token?: string; port?: number } = {};
  if (portStr !== "") {
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: "Port must be an integer between 1 and 65535." };
    updates.port = port;
  }
  if (token.length >= 8) updates.token = token;
  else if (token.length > 0) return { error: "That token looks too short." };
  if (Object.keys(updates).length === 0) return { error: "Nothing to save — enter a port and/or a token." };
  return { updates };
}

export function initSettings(el: SettingsElements, statusText: () => string): { refresh: () => Promise<void> } {
  const say = (text: string) => {
    el.message.textContent = text;
  };

  const refresh = async () => {
    const [{ token: overrideToken, port: overridePort }, identity, pairing] = await Promise.all([
      chrome.storage.local.get(["token", "port"]),
      getProfileIdentity(),
      resolvePairing(),
    ]);
    el.status.textContent = `Status: ${statusText()}`;
    el.profileLabel.value = identity.userLabel ?? "";
    const mode = pairing.overridden.token || pairing.overridden.port ? "override" : "auto";
    el.pairing.textContent =
      `Pairing: ${mode} · port ${pairing.port} · token ${pairing.token.slice(0, 8)}… · profile ${identity.profile} (${identity.label})`;
    // Don't clobber what the user is typing.
    if (document.activeElement !== el.port) el.port.value = typeof overridePort === "number" ? String(overridePort) : "";
    if (document.activeElement !== el.token) el.token.value = typeof overrideToken === "string" ? overrideToken : "";
  };

  el.save.addEventListener("click", async () => {
    const parsed = parseOverride(el.token.value, el.port.value);
    if ("error" in parsed) {
      say(parsed.error);
      return;
    }
    await chrome.storage.local.set(parsed.updates);
    say("Saved — reconnecting.");
    await refresh();
  });

  el.clear.addEventListener("click", async () => {
    await chrome.storage.local.remove(["token", "port"]);
    say("Override cleared — using automatic pairing.");
    await refresh();
  });

  el.saveLabel.addEventListener("click", async () => {
    const v = el.profileLabel.value.trim();
    if (v) await chrome.storage.local.set({ profileLabel: v.slice(0, 64) });
    else await chrome.storage.local.remove("profileLabel");
    say(v ? "Label saved." : "Label cleared.");
    await refresh();
  });

  return { refresh };
}
