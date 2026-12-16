// Source upgrades execute code. Do not follow an arbitrary replacement remote.
export function trustedOrigin(url) {
  return /^(?:https:\/\/github\.com\/|git@github\.com:)when27\/agent-hub(?:\.git)?$/i.test(url || "");
}
