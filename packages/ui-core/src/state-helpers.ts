import { DEFAULT_AMBILIGHT_EFFECTS, DEFAULT_VPN_COUNTRIES, type SystemState } from "@qouchpotato/protocol";

/**
 * VPN countries offered by the daemon (`vpn.countries`, from its config). Falls back to the protocol defaults only
 * while the list is unknown (no state yet, or a daemon ≤ 0.2 that does not report it).
 */
export function vpnCountriesOf(state: SystemState | null | undefined): readonly string[] {
  const countries = state?.vpn?.countries;
  return countries && countries.length > 0 ? countries : DEFAULT_VPN_COUNTRIES;
}

/** Hyperion effects reported by the daemon (`ambilight.effects`), with a fallback while none are known. */
export function ambilightEffectsOf(state: SystemState | null | undefined): readonly string[] {
  const effects = state?.ambilight?.effects;
  return effects && effects.length > 0 ? effects : DEFAULT_AMBILIGHT_EFFECTS;
}
