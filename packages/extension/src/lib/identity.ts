/**
 * Stable per-profile identifier.
 *
 * We cannot use chrome.runtime.id: for unpacked extensions Chrome derives the
 * extension ID from the ON-DISK path of the unpacked folder, not per-profile.
 * Two Chrome profiles that "Load unpacked" the same /dist directory end up
 * sharing an extension ID — which would collapse them into one bridge slot
 * and cause takeover flicker.
 *
 * Instead: a random tag minted on first run and persisted in
 * chrome.storage.local, which IS profile-scoped. (Reading the signed-in
 * account would need the identity.email permission — "Read your email
 * address" — for nothing more than a label, so we don't.)
 *
 * The user-set label from the settings takes priority over the tag prefix.
 */
export interface ProfileIdentity {
  profile: string;
  /** What agents see: the user's label, else the tag prefix. */
  label: string;
  /** The label the user set, if any. */
  userLabel: string | undefined;
}

export async function getProfileIdentity(): Promise<ProfileIdentity> {
  const stored = await chrome.storage.local.get(["profileTag", "profileLabel"]);

  let profile: string;
  if (typeof stored.profileTag === "string" && stored.profileTag.length >= 10) {
    profile = stored.profileTag;
  } else {
    const random = crypto.getRandomValues(new Uint8Array(8));
    const hex = Array.from(random).map((b) => b.toString(16).padStart(2, "0")).join("");
    profile = `p-${hex}`;
    await chrome.storage.local.set({ profileTag: profile });
  }

  const userLabel =
    typeof stored.profileLabel === "string" && stored.profileLabel.trim()
      ? stored.profileLabel.trim().slice(0, 64)
      : undefined;
  return { profile, label: userLabel ?? profile.slice(0, 12), userLabel };
}
