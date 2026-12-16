import type { Profile } from "./api";
import { profileGroup } from "./connections";

const ungrouped = "Без группы";
const compositionGroups = new Map([
  ["chain", "Chains"],
  ["policy", "Policy Groups"],
  ["custom", "Configs"],
]);

// Defaults are applied once, when a draft is created. Existing profile
// membership is always authoritative, including an explicit "Без группы".
export function defaultProfileGroup(protocol: string) {
  return compositionGroups.get(protocol) ?? ungrouped;
}

export function groupSuggestions(
  profiles: readonly Profile[],
  preferred?: string,
) {
  const groups = new Set([ungrouped]);
  if (preferred) groups.add(preferred);
  for (const profile of profiles) {
    if (!profile.source) groups.add(profileGroup(profile));
  }
  return [...groups];
}

export function defaultImportGroup(text: string) {
  const source = text.trim();
  // An empty override asks Library::import to preserve the archive's groups.
  if (/^[ \t]*sbp-profile:\/\//m.test(source)) return "";
  if (source.startsWith("{") && source.endsWith("}")) {
    try {
      const config = JSON.parse(source);
      if (config.schema === "sbp.profiles.v1") return "";
      // Only a standalone custom configuration goes to Configs. Clash and
      // sing-box imports can also contain individual selectable servers.
      if (
        Array.isArray(config.outbounds) &&
        config.outbounds[0]?.protocol &&
        !config.proxies &&
        !config.endpoints &&
        !config.outbounds.some((node: { type?: string } | null) => node?.type)
      )
        return defaultProfileGroup("custom");
    } catch {
      // The native importer validates the finished text on submission.
    }
  }
  return ungrouped;
}
