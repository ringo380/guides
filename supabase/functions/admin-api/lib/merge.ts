/**
 * Assemble the overview payload. The progress section is labelled with its
 * population because it describes a different group from first-party traffic
 * (served separately by /traffic), and the two will never agree.
 *
 * A Google Analytics section used to sit here as well. It counted only readers
 * who accepted the cookie banner and did not block the tag - about 3% of the
 * page views first-party collection sees - so it was removed (#198).
 */
export function buildPayload(
  range: string,
  progress: unknown,
  now: Date,
): unknown {
  return {
    range,
    generatedAt: now.toISOString(),
    progress: {
      population: "signed-in users only",
      ...(progress as Record<string, unknown>),
    },
  };
}
