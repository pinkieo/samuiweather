/**
 * Koh Samui Spire source switch.
 *
 * `SPIRE_SAMUI_SOURCE=opf` (default) uses Optimized Point `custom:PR_W1XNKK0`
 * as the full Samui forecast. `SPIRE_SAMUI_SOURCE=standard` restores Standard
 * Point plus the Optimized Point probability overlay. Other locations (Krabi)
 * always stay on Standard Point.
 */

export type SamuiSpireSource = 'opf' | 'standard';

export const DEFAULT_SAMUI_SPIRE_SOURCE: SamuiSpireSource = 'opf';

export function parseSamuiSpireSource(raw: string | undefined | null): SamuiSpireSource {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'standard') return 'standard';
  return DEFAULT_SAMUI_SPIRE_SOURCE;
}

/** Live env read so a Vercel env change rolls back without a code revert. */
export function getSamuiSpireSource(): SamuiSpireSource {
  return parseSamuiSpireSource(process.env.SPIRE_SAMUI_SOURCE);
}

export function isSamuiOpfPrimarySource(): boolean {
  return getSamuiSpireSource() === 'opf';
}
