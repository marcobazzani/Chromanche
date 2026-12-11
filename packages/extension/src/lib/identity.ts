/**
 * Stable per-profile identifier.
 *
 * We cannot use chrome.runtime.id: for unpacked extensions Chrome derives the
 * extension ID from the ON-DISK path of the unpacked folder, not per-profile.
 * Two Chrome profiles that "Load unpacked" the same /dist directory end up
 * sharing an extension ID — which would collapse them into one bridge slot
 * and cause takeover flicker.
 *
 * Preferred: chrome.identity.getProfileUserInfo() returns the Chrome profile's
 * signed-in Google account (email + stable Gaia ID). That's Chrome-provided,
 * distinct per profile, and gives us a readable label for free.
 *
 * Fallback: a random tag minted on first run, persisted in
 * chrome.storage.local (which IS profile-scoped). Used for guest / not-signed-
 * in profiles where getProfileUserInfo returns empty.
 *
 * Either way, the user-set label from the settings takes priority over the
 * auto-derived label.
 */
export interface ProfileIdentity {
  profile: string;
  /** What agents see: the user's label, else the account email, else the tag prefix. */
  label: string;
  /** The account email (or "" when the profile isn't signed in). */
  autoLabel: string;
  /** The label the user set, if any. */
  userLabel: string | undefined;
}

export async function getProfileIdentity(): Promise<ProfileIdentity> {
  const stored = await chrome.storage.local.get(["profileTag", "profileLabel"]);

  // First: ask Chrome for the signed-in profile's account info.
  let accountEmail = "";
  let accountId = "";
  try {
    const info = await new Promise<chrome.identity.UserInfo | undefined>((resolve) => {
      chrome.identity.getProfileUserInfo((i) => resolve(i));
    });
    accountEmail = info?.email ?? "";
    accountId = info?.id ?? "";
  } catch {
    // identity permission missing, or API unavailable — fall through to random UUID.
  }

  let profile: string;
  if (accountId) {
    // Chrome-provided, distinct per profile, stable. Prefix distinguishes
    // it from the random fallback.
    profile = `g-${accountId.slice(0, 16)}`;
  } else if (typeof stored.profileTag === "string" && stored.profileTag.length >= 10) {
    profile = stored.profileTag;
  } else {
    // Fallback: random tag stored in profile-scoped storage. Mint on first run.
    const random = crypto.getRandomValues(new Uint8Array(8));
    const hex = Array.from(random).map((b) => b.toString(16).padStart(2, "0")).join("");
    profile = `p-${hex}`;
    await chrome.storage.local.set({ profileTag: profile });
  }

  const userLabel =
    typeof stored.profileLabel === "string" && stored.profileLabel.trim()
      ? stored.profileLabel.trim().slice(0, 64)
      : undefined;
  // Label: user override > account email > tag prefix.
  const label = userLabel ?? (accountEmail || profile.slice(0, 12));
  return { profile, label, autoLabel: accountEmail, userLabel };
}
